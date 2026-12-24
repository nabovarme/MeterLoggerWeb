# MeterLoggerWeb

**MeterLoggerWeb** is the backend monitoring and alarm system for MeterLogger devices. It processes meter data, evaluates user-defined alarm conditions, and sends SMS notifications based on various metrics and conditions.

---

## 🚀 Build & Setup

To build and run the service with Docker:

```sh
docker compose up --build
```

To initialize the database (**only the first time**):

```sh
docker exec -it db /docker-entrypoint-initdb.d/nabovarme_setup.sh
docker cp mysql_backup.sql.bz2 db:/tmp/
docker exec -it db /docker-entrypoint-initdb.d/nabovarme_import.sh
docker exec -it db /docker-entrypoint-initdb.d/nabovarme_triggers.sh
```


---

## 🏗️ Architecture & Docker Services

The application is split into highly isolated micro-services orchestrated by Docker:

* **`web`**: Apache/mod_perl interface containing database-driven diagnostics and the **WebSerial Flash Tool**.
* **`db`**: Robust MariaDB container managing telemetry caches, configurations, and alarm parameters.
* **`mqtt`**: Standard Mosquitto broker distributing secure upstream/downstream packet blocks.
* **`redis`**: High-performance in-memory queue broker decoupling telemetry ingestion from database writes.
* **`firmware_sdk`**: Minimal build context containing ESP8266 compilers and system libraries.
* **`firmware_builder`**: Multithreaded Perl daemon checking out parallel compilations from Redis and wrapping them in virtualized Docker workers.
* **`smsd`**: Cellular SMS gateway routing warning dispatches asynchronously over localized D-Link cellular interfaces.

### MQTT Backend Workers

MQTT messages are received by `mqtt_to_redis.pl` and dispatched to Redis queues for asynchronous processing. Three workers handle the messages according to their purpose: telemetry, device diagnostics, and command responses.

#### `mqtt_to_redis.pl` — MQTT Router

Subscribes to all MQTT topics and routes recognized messages into Redis queues.

- Ignores messages under `/config/`.
- Routes `/sample/vN/` messages to `mqtt:queue:telemetry`.
- Routes command acknowledgements and selected command responses to `mqtt:queue:cmd_ack`.
- Routes device status and diagnostic messages to `mqtt:queue:syslog`.
- Sends certain status and diagnostic messages to both the syslog and command acknowledgement queues.
- Logs and drops topics that do not match a recognized routing rule.

Each queued message contains the MQTT topic and payload, serialized using Perl's `Storable::freeze`.

#### `worker_telemetry.pl` — Meter Telemetry

Consumes messages from `mqtt:queue:telemetry`.

**Topic pattern:**
- `/sample/vN/`

These messages contain meter sample data, including measurements such as energy, volume, temperatures, flow, and other telemetry fields.

#### `worker_syslog.pl` — Device Status and Diagnostics

Consumes messages from `mqtt:queue:syslog`.

**Topic prefixes:**
- `/version/`
- `/status/`
- `/uptime/`
- `/vdd/`
- `/rssi/`
- `/ssid/`
- `/wifi_status/`
- `/ap_status/`
- `/set_ap_mesh_pwd/`
- `/chip_id/`
- `/flash_id/`
- `/flash_size/`
- `/reset_reason/`
- `/network_quality/`
- `/offline/`
- `/flash_error/`
- `/cnx_csa_fn_called/`
- `/mem/`

These messages provide information about firmware, device state, power, memory, Wi-Fi connectivity, network quality, and other operational diagnostics.

#### `worker_cmd_ack.pl` — Command Responses and Acknowledgements

Consumes messages from `mqtt:queue:cmd_ack`.

**Topic prefixes:**
- `/ping/`
- `/open/`
- `/open_until/`
- `/open_until_delta/`
- `/close/`
- `/set_cron/`
- `/cron/`
- `/clear_cron/`
- `/stack_trace_result/`
- `/read_stack_trace/`
- `/set_ssid/`
- `/set_pwd/`
- `/set_ssid_pwd/`
- `/test_ssid_pwd/`
- `/test_ssid_pwd_result/`
- `/start_ap/`
- `/stop_ap/`
- `/start_fallback_ap/`
- `/fallback_status/`
- `/reconnect/`
- `/save/`
- `/restart/`
- `/set_key/`
- `/scan_result/`
- `/ota_update/`
- `/ota_upgrade/`

The following topics are also sent to **both** `mqtt:queue:syslog` and `mqtt:queue:cmd_ack`:

- `/version/`
- `/status/`
- `/uptime/`
- `/vdd/`
- `/rssi/`
- `/ssid/`
- `/wifi_status/`
- `/ap_status/`
- `/set_ap_mesh_pwd/`
- `/chip_id/`
- `/flash_id/`
- `/flash_size/`
- `/reset_reason/`
- `/network_quality/`
- `/offline/`
- `/flash_error/`
- `/cnx_csa_fn_called/`
- `/mem/`

This overlap allows the same device report to be used for operational monitoring and as a response to a command. These lists describe the router's current matching rules; they do not guarantee that every command has a corresponding response.

---

## ⚡ Asynchronous Build Pipeline (How Rebuilding Works)

[Browser GUI: /flasher/index.html]
│ (Sends HTTP Rebuild Request)
▼
[Web Container (Apache)]
│ (Pushes compile task JSON payload)
▼
[Redis: firmware_build_queue]
│ (Pops task asynchronously)
▼
[firmware_builder (build_server.pl)] ➔ Spins up ➔ [docker run firmware_sdk]
│
[Web-Serial Flash Tool (Live Updates)] ◀── [firmwares.json] ◀──┘ (Saves compiled .bin files)

1. **Rebuild Request**: The UI (`/flasher/index.html`) sends a `POST` request to `/api/rebuild` specifying the target meter's serial and selected build modifier options.
2. **Task Queueing**: The Web container translates this into a JSON job block containing compile flags and pushes it onto the `firmware_build_queue` list in Redis.
3. **Execution**: The `build_server.pl` daemon running in the `firmware_builder` container pops the job, grabs the unique cryptography keys for that meter from MariaDB, and triggers a virtualized `docker run firmware_sdk` compilation on the host's Docker socket.
4. **Indexing & UI Sync**: On successful compilation, files are structured under `release/[serial]/[version]`, and an updated `firmwares.json` index is generated. The web browser polls for completion and automatically updates the GUI dropdown once the build is ready to flash.

---

## ⚙️ Environment Configuration (`.env`)

MeterLoggerWeb uses environment variables for configuration. You can create a `.env` file in the project root based on `.env.example`. This file contains settings for SMTP, SMS device, and database credentials.

**Note:** SMS sending is now handled by the smsd container, which communicates with the D-Link DWR-932 web interface to send messages. For this to work, the host running the container must have a wireless network card connected to the router so that smsd can reach the D-Link device over Wi-Fi. You no longer need to configure the SMS device directly in MeterLoggerWeb.

Example `.env`:

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=yourmail@gmail.com
SMTP_PASSWORD=yourpassword
TO_EMAIL=alert@example.com

METERLOGGER_DB_HOST=db:3306
METERLOGGER_DB_USER=nabovarme
METERLOGGER_DB_PASSWORD=secret
MYSQL_ROOT_PASSWORD=secret

DLINK_ROUTER_IP=192.168.0.1
DLINK_ROUTER_USER=admin
DLINK_ROUTER_PASS=pass
```

---

## ⚡ Auto-Alarms

MeterLoggerWeb now supports **auto-alarm templates** stored in the `alarms_auto` table. These templates are automatically synced to the `alarms` table for all meters that are enabled and have valves installed.

### Key Features

- Define reusable alarm templates in `alarms_auto`.
- Templates are automatically synced to all active meters with valves installed.
- Existing alarms are preserved; only missing alarms are created.
- Orphan alarms (alarms for serials that no longer exist) are automatically deleted.
- The template's `description` field is used as the `comment` in the generated alarm.
- SMS notifications are supported per template via `sms_notification` field.

### How it Works

- The `sync_alarms_auto.pl` script runs periodically (cron) to sync templates to alarms.
- It loops over all enabled meters and all enabled templates.
- For each template/meter combination, if an alarm does not exist, it is created.
- Orphan alarms for missing meters are deleted safely.
- Transactions are used to ensure database integrity.

### Example

If you have a template in `alarms_auto`:

| Field             | Value                       |
|------------------|-----------------------------|
| description       | "Valve closed too long"     |
| down_message      | "Check valve!"              |
| up_message        | "Valve back to normal"      |
| repeat            | 0                           |
| default_snooze    | 1800                        |
| sms_notification  | "12345678"               |

When `sync_alarms_auto.pl` runs, an alarm is created for each enabled meter that doesn't already have this alarm, with the `description` used for the `comment` field.

---

## 📌 Built-in / Static Variables

These are predefined variables available in alarm conditions and messages. They are fetched directly from the `meters` and `alarms` tables.

| Variable             | Description                                                                 |
|----------------------|-----------------------------------------------------------------------------|
| `$serial`            | Serial number of the meter                                                  |
| `$info`              | `info` field from the `meters` table                                        |
| `$offline`           | Number of seconds since last update (`now - last_updated`)                  |
| `$closed`              | Indicates if the valve has been closed continuously for the configured delay period (e.g., 10 minutes). 0 = not false closed, 1 = false closed detected |
| `$id`                | ID of the alarm (mostly for templating, not logic)                          |
| `$default_snooze`    | Default snooze duration (in seconds) for this alarm                         |

---

## 📊 Dynamic Sample-Based Variables

These variables are computed by querying the last 5 rows from `samples_cache` for the meter's serial. The system calculates the **median** value.

| Variable             | Description                                                                 |
|----------------------|-----------------------------------------------------------------------------|
| `$energy`            | Median of last 5 values from `samples_cache.energy`                         |
| `$volume`            | Median of last 5 values from `samples_cache.volume`                         |
| `$kwh_remaining`     | Median of last 5 values from `samples_cache.kwh_remaining` (if present)     |
| `$valve_status`      | Median (numeric) of last 5 values from `samples_cache.valve_status`         |
| `$valve_installed`   | From `meters.valve_installed` (not sample-based)                            |
| `$leakage`           | Median flow only if sustained for LEAKAGE_DELAY seconds (detects persistent leaks, filters short spikes) |
| `$your_column`       | Any other column from `samples_cache` can be used the same way              |

✅ Use any valid column name in `samples_cache` as `$column_name`, and it will be replaced with the median of the last 5 values.

---

## 🕒 Recently Added / Time-Windowed Variables

These are **delta values** calculated over the **last 24 hours**, excluding the most recent **10 minutes** to account for hardware response delay (like valve closing time).

| Variable         | Description                                                                 |
|------------------|-----------------------------------------------------------------------------|
| `$energy_day`    | Difference in `energy` between 24h+10min ago and 10min ago                  |
| `$volume_day`    | Difference in `volume` between 24h+10min ago and 10min ago                  |

📎 **Note:** These help detect ongoing usage or flow even after valve closure.

---

## 💧 $closed Variable — Delayed Valve Closure Detection

The $closed variable indicates if a valve has been continuously closed for a configured delay period (default 10 minutes). This helps prevent false alarms from brief or manual valve closures by only flagging false closed when the valve remains closed for the entire delay.

It is functionally similar to:

```perl
$valve_status ne 'open' && $valve_installed
```

…but with built-in debounce logic that ensures the valve has remained closed for at least VALVE_CLOSE_DELAY seconds (default: 600 seconds).

### How it works
- Internally, the system tracks when the valve first reports as `'closed'`.
- If the valve stays closed longer than the delay (`VALVE_CLOSE_DELAY`), `$closed` is set to `1` (true).
- Otherwise, `$closed` is `0` (false).

Use `$closed` in alarm conditions to detect false closed with debounce logic. For example:

```perl
$closed && $volume_day > 1
```

This condition triggers an alarm only if the valve has stayed closed long enough to be considered false closed and significant volume was recorded in the last 24 hours—making false closed detection more reliable.

---

## 🔔 Notification Dispatch & UI Rendering

Notification handling is split into two phases: **dispatch** (alarm evaluation in Perl to Web Push and database history logging) and **display** (API retrieval, deduplication, and rendering in the notifications UI).

Links in `down_message` and `up_message` templates must be enclosed in angle brackets (`<...>`) so they are extracted unambiguously without interfering with surrounding punctuation (for example, `<https://meterlogger.net/detail.epl?serial=$serial>` or `<https://meterlogger.net/snooze.html?$snooze_auth_key>`).

### 1. Notification Dispatch

#### Step 1: Evaluation and Anti-Hysteresis (`meter_alarm.pl`)
- The daemon runs in a 60-second loop and queries enabled alarms joined with `meters`.
- Guards against noise and stale readings:
  - Skips stale meter data (`MAX_DATA_AGE`), unless the condition references `$offline`.
  - Applies valve and leakage hysteresis (`valve_close_delay`, `leakage_delay`) and active time windows (`process_active_window`).
- Manages `snooze_auth_key` (reusing an existing key or generating a new one) and expands `down_message` / `up_message` templates.
- On state transitions or repeats (respecting optional exponential backoff and snooze windows), calls both `sms_send` and `push_send`.

#### Step 2: Payload Construction (`meter_alarm.pl` + `Nabovarme::Push`)
- `sms_send` dispatches the full raw message text (including any links).
- `push_send` sanitizes text via `Nabovarme::Push::format_push_message` (removing `↵`/newlines and extracting/stripping `<...>` snooze or detail URLs), derives a short `title`, sets `urgency` (`high` for active alarms, `normal` for recovery), and keeps `url` pointing to `/notifications.html` (including `alarm_id` and URL-encoded `key` for active alarms).
- When a `detail_url` is present, `push_send` includes it in the payload (`detail_url`) and adds a second `Details` action alongside `Notifications`.
- `Nabovarme::Push` normalizes phone numbers, uses `JSON::true`/`JSON::false` (avoiding invalid export lists), keeps `alarm_id` normalized as a string for the Service Worker, parses raw `down_message`/`up_message` if `body` is missing, caps `actions` at 2, encrypts payloads (RFC 8188/8291), signs VAPID JWTs, and delivers to all matching `push_subscriptions` (pruning expired/revoked endpoints on 401/403/404/410).

#### Step 3: History Logging (`push_messages`)
- When at least one device receives a push notification, a record is inserted into `push_messages` (`phone`, `alarm_id`, `title`, `message`, `url`, `devices_reached`, `unix_time`). The notifications UI reads from this table rather than live push payloads, while `url` continues to point to `/notifications.html`.

### 2. Notifications Page Rendering

#### Step 1: Loading, `detail_url` Resolution, and Deduplication (`notifications.js` → `/api/notifications`)
- `Nabovarme::APINotifications` fetches notifications for the authenticated session (`credentials: 'include'`) joined with `alarms`.
- Without modifying the database schema, `APINotifications` derives `detail_url` on-the-fly by expanding `$serial` and `$id` in `alarms.down_message` / `up_message`, parsing `<...>` URLs via `Nabovarme::Push::format_push_message`, caching results per request (`%detail_url_cache`), and falling back to `/detail.epl?serial=<serial>` when no `<...>` link is defined.
- Deduplicates alarm notifications per meter/bucket (`serial` or `alarm_id` + `up`/`down`) so repeated dispatches for the same active event do not flood the list.
- Supports highlighting via `alarm_id` and `key` query parameters and smoothly scrolls to the matching card.

#### Step 2: Card Contents (`createRow`)
- **Header bar:** Sanitized title (with a UI fallback that strips `<snooze.html>` URLs when the slider is active), timestamp, and delete button (plus swipe-to-delete).
- **Body:** Sanitized message text; inline `<...>` URLs in legacy messages are converted to `.notif-link-pill` elements (with `<snooze.html>` URLs hidden when the slider is active).
- **Detail pill (`detailPill`):** Checks `item.detail_url || item.url` and renders a standalone `.notif-link-pill` inside `.card-actions` when no inline pill is already present **and** the URL targets `detail.epl` or `alarms_detail.epl`. Redundant `notifications.html` and `snooze.html` pills are not rendered as standalone action links.
- **Styling (`notifications.html`):** `.notif-link-pill` styles apply to both `.body` and `.card-actions` so detail pills render consistently as pill buttons.
- **Snooze panel:** Shown only for active alarms (`alarm_state != 0` / not `up`) with a `snooze_auth_key` and `repeat > 0`. The slider uses logarithmic scaling up to 1 year, displays `default_snooze` with `(slide to set)` until adjusted, and calls `/api/snooze/<key>/<seconds>` on `change`.
- **Status line:** Displays confirmation or error feedback after a snooze request.

---

## ✉️ SMS Templates

In the `down_message` and `up_message` fields, you can use any of the above variables with `$` notation. Enclose URLs in `<...>` so they are cleanly parsed for push notifications and UI pills. For example:

```text
Alert: $serial has used $volume_day liters in the past 24 hours. <https://meterlogger.net/detail.epl?serial=$serial>
Snooze link: <https://meterlogger.net/snooze.html?$snooze_auth_key>
```

---

## 🔐 Security

- `snooze_auth_key` is a random token used for snoozing alarms via user links.
- Avoid exposing sensitive alarm conditions in user-facing templates.

---

## 🧪 Example Alarm Condition

```perl
$offline > 3600 && $volume_day > 50
```

This condition triggers if the meter has been offline for more than an hour and has used more than 50 liters in the last 24 hours.

---

## 🛠️ Development Tips

- Use `alarm_state`, `last_notification`, and `snooze` to control notification logic.
- Logs are printed to STDOUT for debug; check container logs if running via Docker.