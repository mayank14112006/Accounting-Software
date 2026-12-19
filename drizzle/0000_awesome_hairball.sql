CREATE TABLE `attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`original_name` text NOT NULL,
	`mime_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256_hash` text NOT NULL,
	`storage_path` text NOT NULL,
	`category` text NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`uploaded_by` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_attachments_hash` ON `attachments` (`business_id`,`sha256_hash`);--> statement-breakpoint
CREATE INDEX `idx_attachments_created` ON `attachments` (`business_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`action` text NOT NULL,
	`actor_user_id` text,
	`actor_name` text DEFAULT 'Owner' NOT NULL,
	`old_value_json` text,
	`new_value_json` text,
	`reason` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_audit_entity` ON `audit_logs` (`business_id`,`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `idx_audit_created` ON `audit_logs` (`business_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `businesses` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`legal_name` text,
	`gstin` text,
	`pan` text,
	`state_code` text DEFAULT '07' NOT NULL,
	`gst_registration_type` text DEFAULT 'regular' NOT NULL,
	`address` text,
	`city` text,
	`pincode` text,
	`phone` text,
	`email` text,
	`bank_name` text,
	`bank_account_no` text,
	`bank_ifsc` text,
	`bank_branch` text,
	`upi_id` text,
	`logo_path` text,
	`default_template` text DEFAULT 'a4_classic' NOT NULL,
	`invoice_header_text` text,
	`invoice_footer_text` text,
	`invoice_watermark` text,
	`negative_stock_policy` text DEFAULT 'warn' NOT NULL,
	`ui_mode` text DEFAULT 'simple' NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `financial_years` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`label` text NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text NOT NULL,
	`is_current` integer DEFAULT 0 NOT NULL,
	`is_closed` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_fy_business_label` ON `financial_years` (`business_id`,`label`);--> statement-breakpoint
CREATE INDEX `idx_fy_business_dates` ON `financial_years` (`business_id`,`start_date`,`end_date`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`type` text NOT NULL,
	`payload_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`run_after` text NOT NULL,
	`locked_at` text,
	`last_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_jobs_status_run_after` ON `jobs` (`status`,`run_after`);--> statement-breakpoint
CREATE INDEX `idx_jobs_business` ON `jobs` (`business_id`);--> statement-breakpoint
CREATE TABLE `period_locks` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`from_date` text NOT NULL,
	`to_date` text NOT NULL,
	`is_locked` integer DEFAULT 1 NOT NULL,
	`reason` text,
	`locked_by` text,
	`locked_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_period_locks_business_dates` ON `period_locks` (`business_id`,`from_date`,`to_date`);--> statement-breakpoint
CREATE TABLE `settings` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`key` text NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_settings_business_key` ON `settings` (`business_id`,`key`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`name` text NOT NULL,
	`email` text,
	`role` text DEFAULT 'owner' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_users_business` ON `users` (`business_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_users_business_email` ON `users` (`business_id`,`email`);--> statement-breakpoint
CREATE TABLE `account_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`parent_id` text,
	`nature` text NOT NULL,
	`affects_gross_profit` integer DEFAULT 0 NOT NULL,
	`is_system` integer DEFAULT 1 NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_id`) REFERENCES `account_groups`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_account_groups_code` ON `account_groups` (`business_id`,`code`);--> statement-breakpoint
CREATE INDEX `idx_account_groups_parent` ON `account_groups` (`parent_id`);--> statement-breakpoint
CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`group_id` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`is_system` integer DEFAULT 0 NOT NULL,
	`is_party_ledger` integer DEFAULT 0 NOT NULL,
	`is_bank_account` integer DEFAULT 0 NOT NULL,
	`opening_balance_paise` integer DEFAULT 0 NOT NULL,
	`opening_balance_side` text DEFAULT 'dr' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `account_groups`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_accounts_business_code` ON `accounts` (`business_id`,`code`);--> statement-breakpoint
CREATE INDEX `idx_accounts_group` ON `accounts` (`business_id`,`group_id`);--> statement-breakpoint
CREATE INDEX `idx_accounts_name` ON `accounts` (`business_id`,`name`);--> statement-breakpoint
CREATE TABLE `bill_allocations` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`voucher_id` text NOT NULL,
	`party_id` text NOT NULL,
	`bill_reference_id` text,
	`allocation_type` text NOT NULL,
	`amount_paise` integer NOT NULL,
	`direction` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`bill_reference_id`) REFERENCES `bill_references`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_bill_alloc_voucher` ON `bill_allocations` (`voucher_id`);--> statement-breakpoint
CREATE INDEX `idx_bill_alloc_party` ON `bill_allocations` (`business_id`,`party_id`);--> statement-breakpoint
CREATE INDEX `idx_bill_alloc_ref` ON `bill_allocations` (`bill_reference_id`);--> statement-breakpoint
CREATE TABLE `bill_references` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`party_id` text NOT NULL,
	`voucher_id` text,
	`ref_number` text NOT NULL,
	`ref_date` text NOT NULL,
	`due_date` text NOT NULL,
	`direction` text NOT NULL,
	`original_amount_paise` integer NOT NULL,
	`settled_amount_paise` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`is_opening` integer DEFAULT 0 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_bill_refs_party_status` ON `bill_references` (`business_id`,`party_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_bill_refs_due_date` ON `bill_references` (`business_id`,`due_date`);--> statement-breakpoint
CREATE TABLE `journal_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`voucher_id` text NOT NULL,
	`account_id` text NOT NULL,
	`party_id` text,
	`line_date` text NOT NULL,
	`debit_paise` integer DEFAULT 0 NOT NULL,
	`credit_paise` integer DEFAULT 0 NOT NULL,
	`narration` text,
	`is_reversal` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_journal_voucher` ON `journal_lines` (`voucher_id`);--> statement-breakpoint
CREATE INDEX `idx_journal_account_date` ON `journal_lines` (`business_id`,`account_id`,`line_date`);--> statement-breakpoint
CREATE INDEX `idx_journal_party_date` ON `journal_lines` (`business_id`,`party_id`,`line_date`);--> statement-breakpoint
CREATE INDEX `idx_journal_date` ON `journal_lines` (`business_id`,`line_date`);--> statement-breakpoint
CREATE TABLE `parties` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`account_id` text NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`trade_name` text,
	`gstin` text,
	`pan` text,
	`gst_registration_type` text DEFAULT 'unregistered' NOT NULL,
	`state_code` text DEFAULT '07' NOT NULL,
	`phone` text,
	`email` text,
	`billing_address` text,
	`shipping_address` text,
	`city` text,
	`pincode` text,
	`credit_limit_paise` integer DEFAULT 0 NOT NULL,
	`credit_days` integer DEFAULT 0 NOT NULL,
	`opening_balance_paise` integer DEFAULT 0 NOT NULL,
	`opening_balance_side` text DEFAULT 'dr' NOT NULL,
	`notes` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_parties_account` ON `parties` (`account_id`);--> statement-breakpoint
CREATE INDEX `idx_parties_business_type` ON `parties` (`business_id`,`type`);--> statement-breakpoint
CREATE INDEX `idx_parties_name` ON `parties` (`business_id`,`name`);--> statement-breakpoint
CREATE INDEX `idx_parties_gstin` ON `parties` (`business_id`,`gstin`);--> statement-breakpoint
CREATE TABLE `voucher_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`voucher_id` text NOT NULL,
	`line_no` integer NOT NULL,
	`item_id` text,
	`account_id` text,
	`description` text,
	`hsn_sac` text,
	`qty_milli` integer DEFAULT 0 NOT NULL,
	`unit_id` text,
	`alt_qty_milli` integer,
	`alt_unit_id` text,
	`rate_ten_k` integer DEFAULT 0 NOT NULL,
	`is_tax_inclusive` integer DEFAULT 0 NOT NULL,
	`gross_amount_paise` integer DEFAULT 0 NOT NULL,
	`discount_paise` integer DEFAULT 0 NOT NULL,
	`taxable_value_paise` integer DEFAULT 0 NOT NULL,
	`taxability` text DEFAULT 'taxable' NOT NULL,
	`gst_rate_bps` integer DEFAULT 0 NOT NULL,
	`cess_rate_bps` integer DEFAULT 0 NOT NULL,
	`cgst_paise` integer DEFAULT 0 NOT NULL,
	`sgst_paise` integer DEFAULT 0 NOT NULL,
	`igst_paise` integer DEFAULT 0 NOT NULL,
	`cess_paise` integer DEFAULT 0 NOT NULL,
	`line_total_paise` integer DEFAULT 0 NOT NULL,
	`cogs_paise` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_voucher_lines_voucher` ON `voucher_lines` (`voucher_id`);--> statement-breakpoint
CREATE INDEX `idx_voucher_lines_item` ON `voucher_lines` (`item_id`);--> statement-breakpoint
CREATE TABLE `voucher_series` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`voucher_type` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text DEFAULT '' NOT NULL,
	`suffix` text DEFAULT '' NOT NULL,
	`padding` integer DEFAULT 4 NOT NULL,
	`next_number` integer DEFAULT 1 NOT NULL,
	`reset_policy` text DEFAULT 'fy' NOT NULL,
	`is_default` integer DEFAULT 1 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_voucher_series_name` ON `voucher_series` (`business_id`,`voucher_type`,`name`);--> statement-breakpoint
CREATE TABLE `vouchers` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`financial_year_id` text NOT NULL,
	`series_id` text,
	`voucher_type` text NOT NULL,
	`voucher_number` text NOT NULL,
	`voucher_date` text NOT NULL,
	`due_date` text,
	`party_id` text,
	`place_of_supply_state_code` text,
	`is_interstate` integer DEFAULT 0 NOT NULL,
	`is_reverse_charge` integer DEFAULT 0 NOT NULL,
	`supply_type` text DEFAULT 'taxable' NOT NULL,
	`party_bill_no` text,
	`party_bill_date` text,
	`reference_voucher_id` text,
	`subtotal_paise` integer DEFAULT 0 NOT NULL,
	`discount_total_paise` integer DEFAULT 0 NOT NULL,
	`taxable_total_paise` integer DEFAULT 0 NOT NULL,
	`cgst_total_paise` integer DEFAULT 0 NOT NULL,
	`sgst_total_paise` integer DEFAULT 0 NOT NULL,
	`igst_total_paise` integer DEFAULT 0 NOT NULL,
	`cess_total_paise` integer DEFAULT 0 NOT NULL,
	`round_off_paise` integer DEFAULT 0 NOT NULL,
	`grand_total_paise` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`reverses_voucher_id` text,
	`reversed_by_voucher_id` text,
	`narration` text,
	`source_type` text DEFAULT 'manual' NOT NULL,
	`source_batch_id` text,
	`idempotency_key` text,
	`e_invoice_irn` text,
	`e_way_bill_no` text,
	`metadata_json` text,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_by` text DEFAULT 'Owner' NOT NULL,
	`updated_by` text,
	`cancelled_by` text,
	`cancelled_at` text,
	`cancel_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`financial_year_id`) REFERENCES `financial_years`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`series_id`) REFERENCES `voucher_series`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`reference_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`reverses_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`reversed_by_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_voucher_number` ON `vouchers` (`business_id`,`voucher_type`,`financial_year_id`,`voucher_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_voucher_idempotency` ON `vouchers` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_vouchers_date` ON `vouchers` (`business_id`,`voucher_date`);--> statement-breakpoint
CREATE INDEX `idx_vouchers_party` ON `vouchers` (`business_id`,`party_id`);--> statement-breakpoint
CREATE INDEX `idx_vouchers_type_status` ON `vouchers` (`business_id`,`voucher_type`,`status`);--> statement-breakpoint
CREATE INDEX `idx_vouchers_party_bill` ON `vouchers` (`business_id`,`party_id`,`party_bill_no`);--> statement-breakpoint
CREATE TABLE `item_unit_conversions` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`alternate_unit_id` text NOT NULL,
	`factor_milli` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`alternate_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_item_alt_unit` ON `item_unit_conversions` (`item_id`,`alternate_unit_id`);--> statement-breakpoint
CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`sku` text,
	`name` text NOT NULL,
	`description` text,
	`hsn_sac` text,
	`item_type` text DEFAULT 'goods' NOT NULL,
	`taxability` text DEFAULT 'taxable' NOT NULL,
	`gst_rate_bps` integer DEFAULT 0 NOT NULL,
	`cess_rate_bps` integer DEFAULT 0 NOT NULL,
	`base_unit_id` text NOT NULL,
	`sale_rate_ten_k` integer DEFAULT 0 NOT NULL,
	`purchase_rate_ten_k` integer DEFAULT 0 NOT NULL,
	`is_tax_inclusive_sale` integer DEFAULT 0 NOT NULL,
	`is_tax_inclusive_purchase` integer DEFAULT 0 NOT NULL,
	`opening_qty_milli` integer DEFAULT 0 NOT NULL,
	`opening_rate_ten_k` integer DEFAULT 0 NOT NULL,
	`opening_value_paise` integer DEFAULT 0 NOT NULL,
	`current_qty_milli` integer DEFAULT 0 NOT NULL,
	`avg_cost_ten_k` integer DEFAULT 0 NOT NULL,
	`low_stock_milli` integer DEFAULT 0 NOT NULL,
	`batch_tracking_enabled` integer DEFAULT 0 NOT NULL,
	`serial_tracking_enabled` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`base_unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_items_business_name` ON `items` (`business_id`,`name`);--> statement-breakpoint
CREATE INDEX `idx_items_hsn` ON `items` (`business_id`,`hsn_sac`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_items_business_sku` ON `items` (`business_id`,`sku`);--> statement-breakpoint
CREATE TABLE `stock_adjustments` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`item_id` text NOT NULL,
	`adjustment_date` text NOT NULL,
	`adjustment_type` text NOT NULL,
	`qty_milli` integer NOT NULL,
	`rate_ten_k` integer NOT NULL,
	`value_paise` integer NOT NULL,
	`reason` text NOT NULL,
	`voucher_id` text,
	`created_by` text DEFAULT 'Owner' NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_stock_adj_item_date` ON `stock_adjustments` (`business_id`,`item_id`,`adjustment_date`);--> statement-breakpoint
CREATE TABLE `stock_movements` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`item_id` text NOT NULL,
	`voucher_id` text,
	`voucher_line_id` text,
	`adjustment_id` text,
	`movement_type` text NOT NULL,
	`movement_date` text NOT NULL,
	`movement_seq` integer DEFAULT 0 NOT NULL,
	`qty_milli` integer NOT NULL,
	`unit_rate_ten_k` integer NOT NULL,
	`value_paise` integer NOT NULL,
	`running_qty_milli` integer NOT NULL,
	`running_value_paise` integer NOT NULL,
	`running_avg_cost_ten_k` integer NOT NULL,
	`cogs_paise` integer DEFAULT 0 NOT NULL,
	`is_reversed` integer DEFAULT 0 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`voucher_line_id`) REFERENCES `voucher_lines`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`adjustment_id`) REFERENCES `stock_adjustments`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_stock_mov_item_order` ON `stock_movements` (`item_id`,`movement_date`,`movement_seq`,`id`);--> statement-breakpoint
CREATE INDEX `idx_stock_mov_voucher` ON `stock_movements` (`voucher_id`);--> statement-breakpoint
CREATE INDEX `idx_stock_mov_date` ON `stock_movements` (`business_id`,`movement_date`);--> statement-breakpoint
CREATE TABLE `units` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`decimal_places` integer DEFAULT 0 NOT NULL,
	`is_system` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_units_business_code` ON `units` (`business_id`,`code`);--> statement-breakpoint
CREATE TABLE `ai_usage_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`usage_date` text NOT NULL,
	`model` text NOT NULL,
	`document_count` integer DEFAULT 1 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`estimated_cost_micro_usd` integer DEFAULT 0 NOT NULL,
	`batch_id` text,
	`status` text NOT NULL,
	`error_message` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `upload_batches`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_ai_usage_date` ON `ai_usage_logs` (`business_id`,`usage_date`);--> statement-breakpoint
CREATE TABLE `bank_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`account_id` text NOT NULL,
	`bank_name` text NOT NULL,
	`account_holder_name` text,
	`account_number_masked` text,
	`account_number_last4` text,
	`ifsc` text,
	`branch` text,
	`opening_balance_paise` integer DEFAULT 0 NOT NULL,
	`opening_balance_date` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_bank_accounts_ledger` ON `bank_accounts` (`account_id`);--> statement-breakpoint
CREATE INDEX `idx_bank_accounts_business` ON `bank_accounts` (`business_id`);--> statement-breakpoint
CREATE TABLE `bank_column_mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`bank_name` text NOT NULL,
	`signature` text NOT NULL,
	`date_col` text NOT NULL,
	`narration_col` text NOT NULL,
	`ref_col` text,
	`debit_col` text,
	`credit_col` text,
	`amount_col` text,
	`type_col` text,
	`balance_col` text,
	`date_format` text DEFAULT 'DD/MM/YYYY' NOT NULL,
	`header_row_index` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_bank_mapping_sig` ON `bank_column_mappings` (`business_id`,`signature`);--> statement-breakpoint
CREATE TABLE `bank_rows` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`bank_account_id` text NOT NULL,
	`row_index` integer NOT NULL,
	`txn_date` text NOT NULL,
	`value_date` text,
	`narration` text NOT NULL,
	`reference_no` text,
	`debit_paise` integer DEFAULT 0 NOT NULL,
	`credit_paise` integer DEFAULT 0 NOT NULL,
	`balance_paise` integer,
	`row_fingerprint` text NOT NULL,
	`is_duplicate` integer DEFAULT 0 NOT NULL,
	`match_source` text DEFAULT 'suspense' NOT NULL,
	`matched_rule_id` text,
	`suggested_account_id` text,
	`suggested_party_id` text,
	`suggested_voucher_type` text,
	`confidence_bps` integer DEFAULT 0 NOT NULL,
	`review_status` text DEFAULT 'pending' NOT NULL,
	`posted_voucher_id` text,
	`raw_json` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `upload_batches`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bank_account_id`) REFERENCES `bank_accounts`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`matched_rule_id`) REFERENCES `bank_rules`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`suggested_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`suggested_party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`posted_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_bank_rows_batch` ON `bank_rows` (`batch_id`,`row_index`);--> statement-breakpoint
CREATE INDEX `idx_bank_rows_fingerprint` ON `bank_rows` (`business_id`,`bank_account_id`,`row_fingerprint`);--> statement-breakpoint
CREATE INDEX `idx_bank_rows_date` ON `bank_rows` (`business_id`,`txn_date`);--> statement-breakpoint
CREATE TABLE `bank_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`bank_account_id` text,
	`priority` integer DEFAULT 100 NOT NULL,
	`match_field` text DEFAULT 'narration' NOT NULL,
	`match_type` text DEFAULT 'contains' NOT NULL,
	`pattern` text NOT NULL,
	`target_account_id` text NOT NULL,
	`target_party_id` text,
	`voucher_type` text NOT NULL,
	`hit_count` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bank_account_id`) REFERENCES `bank_accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`target_party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_bank_rules_priority` ON `bank_rules` (`business_id`,`is_active`,`priority`);--> statement-breakpoint
CREATE TABLE `extracted_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`document_kind` text NOT NULL,
	`ai_model` text,
	`ai_raw_json` text,
	`ai_total_paise` integer,
	`computed_total_paise` integer,
	`has_total_mismatch` integer DEFAULT 0 NOT NULL,
	`duplicate_of_voucher_id` text,
	`matched_party_id` text,
	`confidence_json` text,
	`review_status` text DEFAULT 'pending' NOT NULL,
	`posted_voucher_id` text,
	`reviewed_by` text,
	`reviewed_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `upload_batches`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`duplicate_of_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`matched_party_id`) REFERENCES `parties`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`posted_voucher_id`) REFERENCES `vouchers`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_extracted_docs_batch` ON `extracted_documents` (`batch_id`);--> statement-breakpoint
CREATE INDEX `idx_extracted_docs_status` ON `extracted_documents` (`business_id`,`review_status`);--> statement-breakpoint
CREATE TABLE `upload_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`business_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`detected_type` text NOT NULL,
	`confirmed_type` text NOT NULL,
	`bank_account_id` text,
	`status` text DEFAULT 'uploaded' NOT NULL,
	`opening_balance_paise` integer,
	`closing_balance_paise` integer,
	`computed_closing_paise` integer,
	`balance_check_passed` integer,
	`total_rows` integer DEFAULT 0 NOT NULL,
	`matched_rows` integer DEFAULT 0 NOT NULL,
	`posted_rows` integer DEFAULT 0 NOT NULL,
	`error_message` text,
	`is_demo` integer DEFAULT 0 NOT NULL,
	`uploaded_by` text DEFAULT 'Owner' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`business_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`bank_account_id`) REFERENCES `bank_accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_upload_batches_status` ON `upload_batches` (`business_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_upload_batches_created` ON `upload_batches` (`business_id`,`created_at`);