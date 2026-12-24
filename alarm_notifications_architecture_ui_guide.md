# Alarm Notifications Architecture & UI Guide

This document summarizes the end-to-end flow for dispatching alarm notifications and rendering them on the Notifications page.

## 1. Notification Dispatch Pipeline

### Step 1: Evaluation & Anti-Hysteresis (`meter_alarm.pl`)
- The daemon runs a 60-second polling loop, loading enabled alarms joined with `meters` state.
- Noise and stale-data guards:
  - Skips outdated telemetry (`MAX_DATA_AGE`) unless the condition references `$offline`.
  - Applies valve and leakage hysteresis (`valve_close_delay`, `leakage_delay`) and active schedule windows (`process_active_window`).
- Manages `snooze_auth_key` (reusing an existing key or generating a new one) and expands `down_message` / `up_message` templates.
- On state transitions or repeats (respecting optional exponential backoff and active snooze windows), triggers both `sms_send` and `push_send`.

### Step 2: Payload Construction (`meter_alarm.pl` & `Nabovarme::Push`)
- `sms_send` sends the full raw message (including links).
- `push_send` sanitizes text via `Nabovarme::Push::format_push_message` (removing `↵`/line breaks and raw snooze/detail URLs), derives a concise `title`, sets `urgency` (`high` for active alarms, `normal` for recovery), and builds a `url` pointing to `/notifications.html` (with `alarm_id` and URL-encoded `key` for active alarms).
- `Nabovarme::Push` normalizes phone numbers, uses `JSON::true` / `JSON::false` (without invalid symbol exports), caps `actions` to at most 2 entries, encrypts payloads (RFC 8188/8291), signs VAPID JWTs, delivers to matching `push_subscriptions`, and prunes dead subscriptions on `401`/`403`/`404`/`410`.

### Step 3: History Logging (`push_messages`)
- When at least one device receives a push notification, a record is inserted into `push_messages` (`phone`, `alarm_id`, `title`, `message`, `url`, `devices_reached`, `unix_time`). The Notifications page reads from this history rather than live push payloads.

## 2. Notifications Page Rendering

### Step 1: Fetching & Deduplication (`notifications.js` -> `/api/notifications`)
- Fetches notifications for the authenticated session (`credentials: 'include'`).
- Deduplicates alarm items per meter/bucket (`serial` or `alarm_id` + `up`/`down`) so repeated dispatches for the same active event do not flood the list.
- Supports deep-link highlighting (`alarm_id` and `key`) and smooth scrolling to the matching card.

### Step 2: Card Anatomy (`createRow`)
- **Header:** Sanitized title (with UI fallback stripping snooze URLs when the slider is active), timestamp, and delete controls (button and swipe-to-delete).
- **Body:** Sanitized message text; inline URLs in legacy entries convert to `.notif-link-pill` elements (while snooze URLs are hidden when the slider is active).
- **Detail Pill (`detailPill`):** Rendered only when no inline pill is already present **and** `item.url` is a safe URL targeting `detail.epl` or `alarms_detail.epl`. Redundant `notifications.html` and `snooze.html` action links are omitted.
- **Snooze Panel:** Shown only for active alarms (`alarm_state != 0` / non-`up`) with a `snooze_auth_key` and `repeat > 0`. Uses a logarithmic slider up to 1 year, displays `default_snooze` as `(slide to set)` until adjusted, and submits to `/api/snooze/<key>/<seconds>` on `change`.
- **Status Line:** Displays confirmation or error feedback after a snooze request.