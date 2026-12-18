-- Migration 0024: Add optional group_nickname for linked product group boxes in Masters
ALTER TABLE products ADD COLUMN IF NOT EXISTS group_nickname text;
