#!/usr/bin/perl -w

# Anti-hysteresis:
# 1) Valve state ($closed): time-filtered using VALVE_CLOSE_DELAY to ensure the valve
#    is continuously closed before being considered valid.
#
# 2) Alarm state: cleared only after a stable normal condition for ALARM_CLEAR_DELAY
#    to prevent rapid alarm flapping due to transient conditions.

use warnings;
use strict;
use utf8;
use Data::Dumper;
use DBI;
use Statistics::Basic qw(median);
use Math::Random::Secure qw(irand);
use File::Basename;
use File::Path qw(make_path);
use DateTime;
use JSON;
use URI::Escape ();

use Nabovarme::Db;
use Nabovarme::Utils;
use Nabovarme::AlarmEvaluator;
use Nabovarme::Number::Phone;
use Nabovarme::Push;

# --------------------------
# CONSTANTS
# --------------------------
# Fallback anti-hysteresis delay before clearing an active alarm (prevents flapping if DB value not set)
use constant ALARM_CLEAR_DELAY => 600;

# Fallback anti-hysteresis delay before considering valve fully closed (filters transient changes if DB value not set)
use constant VALVE_CLOSE_DELAY => 600;

# Fallback anti-hysteresis delay before treating flow as real leakage (ignores spikes if DB value not set)
use constant LEAKAGE_DELAY => 300;

# Fallback count of initial repeats without exponential backoff (used if DB value not set)
use constant INITIAL_NO_BACKOFF => 2;

use constant MAX_DATA_AGE => 86400; # seconds (e.g. 1 day)

# --------------------------------------------------
# AUTOFUSH OUTPUT ENABLED
# --------------------------------------------------
# $| = 1 forces immediate flushing of STDOUT.
$| = 1;

# Script name derived from invocation name ($0)
# Used for logging / identification purposes
my $script_name = basename($0 . ".pl");

# ==================================================
# DATABASE INITIALIZATION (SYSTEM OF RECORD)
# ==================================================
# DB holds:
#   - alarm definitions
#   - meter metadata
#   - historical sensor samples
#
# Unlike Redis, DB is persistent and authoritative.
my $dbh = Nabovarme::Db->my_connect
	or log_die("Can't connect to DB: $!");

# Enable auto-reconnect to survive transient DB failures
$dbh->{'mysql_auto_reconnect'} = 1;

log_debug("Connected to DB");

# ==================================================
# SIGNAL HANDLING (GRACEFUL SHUTDOWN CONTROL)
# ==================================================
# This daemon is designed to run continuously.
# Signals allow controlled shutdown without corrupting state.

my $shutdown_requested = 0;

# --------------------------------------------------
# SIGTERM (normal service stop)
# --------------------------------------------------
# Used by systemd / orchestration systems
# → finish current loop, then exit cleanly
$SIG{TERM} = sub {
	log_debug("SIGTERM received, will shutdown after current loop...");
	$shutdown_requested = 1;
};

# --------------------------------------------------
# SIGINT (manual interruption: Ctrl+C)
# --------------------------------------------------
# Same behavior as SIGTERM for consistency
$SIG{INT} = sub {
	log_debug("SIGINT received, will shutdown after current loop...");
	$shutdown_requested = 1;
};

# --------------------------------------------------
# SCHEMA CACHE (samples_cache columns)
# --------------------------------------------------
my $samples_cache_fields = {};

my $sth = $dbh->prepare("DESCRIBE samples_cache");
$sth->execute();

while (my $row = $sth->fetchrow_hashref) {
	$samples_cache_fields->{$row->{Field}} = 1;
}

# ==================================================
# RUNTIME CONFIGURATION STORE
# ==================================================
# Holds per-serial runtime overrides derived from DB + constants.
# Rebuilt each cycle in process_alarms().
my $alarm_config = {};

# ==================================================
# MAIN LOOP
# ==================================================
# This is a polling-based scheduler running forever:
#
# Cycle flow:
#   1. generate run_id (timestamp)
#   2. evaluate all alarms
#   3. optionally dump debug snapshot
#   4. sleep 60s
#
# Each loop is independent and stateless except Redis/DB.

my $run_id = 0;
while (1) {

	# Unique identifier for this evaluation cycle
	# Used for logging correlation across alarms
	$run_id = time();

	log_debug("===== MAIN LOOP START run_id=$run_id =====", {
		-custom_tag => "MAIN:$run_id"
	});

	# Core system function:
	#   loads alarms → resolves state → evaluates → triggers actions
	process_alarms($run_id);

	# --------------------------------------------------
	# GRACEFUL SHUTDOWN CHECK
	# --------------------------------------------------
	# Signal handlers only set a flag.
	# Actual exit happens here between cycles.
	last if $shutdown_requested;

	# Fixed polling interval (1 minute)
	sleep 60;
}

# --------------------------
# PROCESS ALARMS
# --------------------------
# Fetches all enabled alarms and merges them with current meter metadata
sub process_alarms {
	my ($run_id) = @_;

	# --------------------------------------------------
	# LOAD ALL ACTIVE ALARMS + METER STATE (JOINED VIEW)
	# --------------------------------------------------
	# This query is the "entry point" for the entire system cycle.
	#
	# It fetches:
	#   - alarm configuration (rules, thresholds, messaging)
	#   - runtime state (last_notification, alarm_state, counters)
	#   - meter telemetry (valve state, last_updated, metadata)
	#
	# JOIN ensures each alarm evaluation has a consistent snapshot
	# of both rule + sensor state.
	my $sth = $dbh->prepare(qq[
		SELECT
			alarms.id, alarms.enabled, alarms.auto_id, alarms.serial, alarms.condition,
			alarms.alarm_state, alarms.condition_state, alarms.condition_error, alarms.condition_warning,
			alarms.last_notification, alarms.repeat, alarms.alarm_count,
			alarms.exp_backoff_enabled, alarms.initial_no_backoff,
			alarms.alarm_clear_delay, alarms.valve_close_delay, alarms.leakage_delay,
			alarms.clear_pending_since, alarms.valve_closed_since, alarms.leak_since,
			alarms.snooze, alarms.default_snooze, alarms.snooze_auth_key,
			alarms.sms_notification, alarms.sms_enabled, alarms.push_enabled,
			alarms.down_message, alarms.up_message,
			alarms.in_active_window, alarms.active_from_sec, alarms.active_to_sec,
			alarms.timezone, alarms.comment,
			meters.info, meters.valve_status, meters.valve_installed, meters.last_updated
		FROM alarms
		JOIN meters ON alarms.serial = meters.serial
		WHERE alarms.enabled
	]);

	$sth->execute;

	# --------------------------------------------------
	# PROCESS EACH ALARM INDEPENDENTLY
	# --------------------------------------------------
	# Each row represents a fully self-contained evaluation unit.
	while (my $alarm = $sth->fetchrow_hashref) {

		# --------------------------------------------------
		# CONFIGURATION LAYERING (DB > DEFAULT CONSTANTS)
		# --------------------------------------------------
		# Build per-serial runtime configuration.
		#
		# Priority order:
		#   1. DB override (per alarm / per meter tuning)
		#   2. System constant fallback (safe defaults)

		$alarm_config->{$alarm->{serial}} = {

			# --------------------------------------------------
			# ALARM CLEAR DELAY (hysteresis for recovery)
			# --------------------------------------------------
			alarm_clear_delay =>
				defined $alarm->{alarm_clear_delay} && $alarm->{alarm_clear_delay} ne ''
					? $alarm->{alarm_clear_delay}
					: ALARM_CLEAR_DELAY,

			# --------------------------------------------------
			# VALVE STABILITY DELAY
			# --------------------------------------------------
			# Ensures valve must remain closed continuously
			# before being treated as "closed"
			valve_close_delay =>
				defined $alarm->{valve_close_delay} && $alarm->{valve_close_delay} ne ''
					? $alarm->{valve_close_delay}
					: VALVE_CLOSE_DELAY,

			# --------------------------------------------------
			# BACKOFF CONTROL
			# --------------------------------------------------
			# Number of initial alarm repetitions before
			# exponential backoff kicks in.
			initial_no_backoff =>
				defined $alarm->{initial_no_backoff} && $alarm->{initial_no_backoff} ne ''
					? $alarm->{initial_no_backoff}
					: INITIAL_NO_BACKOFF,

			# --------------------------------------------------
			# LEAKAGE DETECTION DELAY
			# --------------------------------------------------
			# Flow must persist continuously for this duration
			# before being classified as leakage
			leakage_delay =>
				defined $alarm->{leakage_delay} && $alarm->{leakage_delay} ne ''
					? $alarm->{leakage_delay}
					: LEAKAGE_DELAY,
		};

		# --------------------------------------------------
		# CORE EVALUATION STEP
		# --------------------------------------------------
		# Each alarm is evaluated independently using:
		#   - resolved meter state
		#   - Redis hysteresis state
		#   - DB configuration rules
		#
		# This is the "decision engine" per alarm.
		evaluate_alarm($alarm, $run_id);
	}

}

# --------------------------
# EVALUATE ALARM
# --------------------------
# Determines if an alarm condition is met and handles notification logic
sub evaluate_alarm {
	my ($alarm, $run_id) = @_;

	my $now = time();
	my $last_updated = $alarm->{last_updated};

	# Raw condition string from DB (e.g. "$flow > 10 && $closed")
	my $condition = $alarm->{condition};

	# --------------------------------------------------
	# SAFETY: IGNORE STALE DATA
	# --------------------------------------------------
	# If meter data is too old, we skip evaluation entirely.
	# This prevents:
	#   - false alarms due to disconnected devices
	#   - acting on outdated sensor values
	#
	# MAX_DATA_AGE acts as a hard cutoff (e.g. 24h)
	my $uses_offline = (defined $condition && $condition =~ /\$offline\b/);

	if (defined $last_updated
		&& ($now - $last_updated) > MAX_DATA_AGE
		&& !$uses_offline) {

		log_debug("Skipping alarm due to stale DB data (age=" . ($now - $last_updated) . "s)", {
			-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
		});

		return;
	}

	# Context
	my $serial = $alarm->{serial};
	my $cfg = $alarm_config->{$serial};

	# --------------------------------------------------
	# SNOOZE AUTH KEY MANAGEMENT
	# --------------------------------------------------
	# Each alarm notification includes a key used for snoozing.
	# Reuse existing key if present, otherwise generate a new one.
	my $snooze_auth_key = $alarm->{snooze_auth_key} || generate_snooze_key();

	# --------------------------------------------------
	# MESSAGE TEMPLATE EXPANSION
	# --------------------------------------------------
	my $down_message = fill_template($alarm->{down_message} || 'alarm', $alarm, $snooze_auth_key);
	my $up_message   = fill_template($alarm->{up_message}   || 'normal', $alarm, $snooze_auth_key);

	log_debug("raw condition: " . ($condition // ''), {
		-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
	});

	# --------------------------------------------------
	# VALVE ANTI-HYSTERESIS GATE
	# --------------------------------------------------
	# Returns:
	#   1     → valve has been stably closed for configured delay
	#   0     → valve is open or not yet confirmed stable
	#   undef → valve is transitioning (not stable yet)
	$alarm->{closed_status} = check_delayed_valve_closed($serial);

	my $uses_closed  = (defined $condition && $condition =~ /\$closed\b/);
	my $uses_leakage = (defined $condition && $condition =~ /\$leakage\b/);

	my $closed = $alarm->{closed_status};

	# --------------------------------------------------
	# ONLY SKIP IF CONDITION DEPENDS ON VALVE STATE
	# --------------------------------------------------
	if ($uses_closed || $uses_leakage) {
		if (!defined $closed) {
			log_debug("Skipping evaluation: valve transition still pending", {
				-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
			});

			return;
		}
	}

	# Keep leak_since hysteresis timer in DB in the exact same order as before
	if ($uses_leakage && defined $alarm->{closed_status} && $alarm->{closed_status} == 1) {
		my ($flow) = $dbh->selectrow_array(
			q[SELECT flow FROM samples_cache WHERE serial = ? ORDER BY unix_time DESC LIMIT 1],
			undef, $serial
		);
		$flow ||= 0;

		if ($flow <= 0) {
			$dbh->do(q[UPDATE alarms SET leak_since = NULL WHERE id = ?], undef, $alarm->{id});
			$alarm->{leak_since} = undef;
		} elsif (!$alarm->{leak_since} || $alarm->{leak_since} !~ /^\d+$/) {
			$dbh->do(q[UPDATE alarms SET leak_since = ? WHERE id = ?], undef, $now, $alarm->{id});
			$alarm->{leak_since} = $now;
		}
	}

	# --------------------------------------------------
	# CONDITION EVALUATION (shared safe logic engine)
	# --------------------------------------------------
	# Uses Nabovarme::AlarmEvaluator::evaluate_condition so variable
	# interpolation and ConditionEvaluator stay consistent with APIAlarmDetail.
	my $eval_res = Nabovarme::AlarmEvaluator::evaluate_condition($dbh, $alarm);
	my $eval_alarm_state = $eval_res->{condition_state} ? 1 : 0;
	my $quoted_id = $dbh->quote($alarm->{id});

	log_debug("parsed condition: " . ($eval_res->{parsed_condition} // ''), {
		-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
	});

	# --------------------------
	# CONDITION STATE (ALWAYS UPDATED)
	# --------------------------
	# condition_state mirrors evaluated alarm logic
	# but is updated even outside active window and
	# does not affect notifications by itself
	my $condition_state = $eval_alarm_state ? 1 : 0;

	my $warn_sql = defined $eval_res->{condition_warning} && length $eval_res->{condition_warning}
		? $dbh->quote($eval_res->{condition_warning})
		: 'NULL';

	# --------------------------
	# ERROR HANDLING
	# --------------------------
	if ($eval_res->{condition_error}) {

		log_warn("Condition evaluation error: $eval_res->{condition_error}", {
			-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
		});

		my $err = $dbh->quote($eval_res->{condition_error});

		$dbh->do(qq[
			UPDATE alarms
			SET
				condition_error = $err,
				condition_warning = $warn_sql,
				condition_state = $condition_state
			WHERE id = $quoted_id
		]);

		return;
	}

	# --------------------------
	# NORMAL PATH LOGGING
	# --------------------------
	log_debug("eval_result=$eval_alarm_state condition=" . ($eval_res->{parsed_condition} // ''), {
		-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}",
		rpn         => $eval_res->{rpn},
	});

	$dbh->do(qq[
		UPDATE alarms
		SET
			condition_error = NULL,
			condition_warning = $warn_sql,
			condition_state = $condition_state
		WHERE id = $quoted_id
	]);

	# --------------------------------------------------
	# TIME WINDOW GATE (ALARM LOGIC ONLY)
	# --------------------------------------------------
	# condition_state is always updated,
	# but alarm notifications/state only run
	# inside active window
	my $in_window = process_active_window($alarm);

	if (!$in_window) {
		log_debug("Outside active window (alarm_state skipped, condition_state still updated)", {
			-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
		});

		return;
	}

	# --------------------------------------------------
	# STATE TRANSITION + NOTIFICATION HANDLING
	# --------------------------------------------------
	handle_alarm(
		$alarm,
		$eval_alarm_state,
		$down_message,
		$up_message,
		$snooze_auth_key
	);
}

# --------------------------
# TEMPLATE
# --------------------------
# Substitutes system variables into notification text
sub fill_template {
	my ($template, $alarm, $key) = @_;

	$template =~ s/\$snooze_auth_key/$key/g;
	$template =~ s/\$default_snooze/$alarm->{default_snooze}/g;
	$template =~ s/\$serial/$alarm->{serial}/g;
	$template =~ s/\$id/$alarm->{id}/g;

	return interpolate_variables($template, $alarm);
}

# --------------------------
# VALVE LOGIC (REDIS)
# --------------------------
# Ensures the valve has been closed continuously for VALVE_CLOSE_DELAY seconds
sub check_delayed_valve_closed {
	my ($serial) = @_;

	# Per-serial configuration
	my $cfg = $alarm_config->{$serial};

	# --------------------------------------------------
	# FETCH CURRENT VALVE STATE FROM DB
	# --------------------------------------------------
	# We rely on DB as the source of truth for:
	#   - valve_status (e.g. "closed", "open")
	#   - valve_installed (boolean flag)
	#
	# NOTE: This is intentionally not cached in Redis,
	# since correctness is more important than speed here.
	my $sth = $dbh->prepare(q[
		SELECT
			m.valve_status,
			m.valve_installed,
			a.id,
			a.valve_closed_since
		FROM meters m
		JOIN alarms a ON a.serial = m.serial
		WHERE m.serial = ?
		LIMIT 1
	]);

	$sth->execute($serial);

	my ($status, $installed, $alarm_id, $closed_since)
		= $sth->fetchrow_array;

	return unless defined $alarm_id;

	my $now = time();

	# --------------------------------------------------
	# CASE 1: VALVE NOT CLOSED (or not installed)
	# --------------------------------------------------
	# If:
	#   - valve is open
	#   - valve is missing
	#   - status does not match "close"
	#
	# Then:
	#   - Reset any existing timer (important!)
	#   - Immediately return 0 (definitively NOT closed)
	#
	# This ensures that "closed" must be continuous
	# — any interruption resets the hysteresis window.
	unless ($installed && $status =~ /close/i) {

		$dbh->do(qq[
			UPDATE alarms
			SET valve_closed_since = NULL
			WHERE id = ?
		], undef, $alarm_id);

		return 0;
	}

	# --------------------------------------------------
	# CASE 2: VALVE JUST BECAME CLOSED (start timing)
	# --------------------------------------------------
	# Check when we first observed "closed"

	# If no valid timestamp exists:
	#   - This is the FIRST detection of closed state
	#   - Start a timer in Redis
	#   - Return undef (not stable yet)
	if (!$closed_since || $closed_since !~ /^\d+$/) {

		$dbh->do(qq[
			UPDATE alarms
			SET valve_closed_since = ?
			WHERE id = ?
		], undef, $now, $alarm_id);

		return undef;
	}

	# --------------------------------------------------
	# CASE 3: VALVE CLOSED LONG ENOUGH (stable state)
	# --------------------------------------------------
	# Only consider valve truly closed if it has remained
	# closed continuously for valve_close_delay seconds.
	#
	# This prevents:
	#   - rapid open/close jitter
	#   - transient reporting glitches
	#
	# Return values:
	#   1     → closed (stable)
	#   undef → still waiting for stability
	return ($now - $closed_since >= $cfg->{valve_close_delay})
		? 1
		: undef;
}

# --------------------------
# VARIABLE RESOLVER
# --------------------------
# Iterates through text to find and replace $variable tokens
sub interpolate_variables {
	my ($text, $alarm) = @_;

	# Extract all $variable tokens from the expression
	my @vars = ($text =~ /\$(\w+)/g);

	foreach my $var (@vars) {

		# Resolve each variable against alarm/meter state
		my $value = resolve_var($var, $alarm);

		# Normalize missing/undefined values to 0 for safe evaluation
		$value = 0 if !defined $value || $value eq '';

		# Replace all occurrences of $var with its resolved value
		$text =~ s/\$$var\b/$value/g;
	}

	return $text;
}

# Core logic for fetching sensor data from Redis or DB
# --------------------------------------------------
# Handles arbitrary sensor variables like:
#   $temperature, $pressure, etc.
#
# Resolution strategy:
#   1. Query DB for recent samples
#   2. Compute a stable value (median of last samples)
# --------------------------------------------------
sub resolve_var {
	my ($var, $alarm) = @_;

	# Context
	my $serial = $alarm->{serial};
	my $cfg = $alarm_config->{$serial};

	# --------------------------------------------------
	# DIRECT FIELD MAPPINGS (no computation)
	# --------------------------------------------------
	# These variables come directly from the already-fetched
	# alarm + meter JOIN query → no need for Redis/DB lookup.
	if ($var eq 'info' || $var eq 'valve_status' || $var eq 'valve_installed' || $var eq 'last_updated') {
		return $alarm->{$var};
	}

	# Return device serial
	if ($var eq 'serial') {
		return $serial;
	}

	# --------------------------------------------------
	# OFFLINE DETECTION
	# --------------------------------------------------
	# Returns "seconds since last update"
	# → allows conditions like: $offline > 600
	# Note: this does a DB lookup each time (potential hotspot)
	if ($var eq 'offline') {
		my $sth = $dbh->prepare("SELECT last_updated FROM meters WHERE serial = ?");
		$sth->execute($serial);
		my ($lu) = $sth->fetchrow_array;

		# If no timestamp exists, treat as "just updated"
		# (prevents false massive offline values)
		return time() - ($lu || time());
	}

	# --------------------------------------------------
	# AC CURRENT WATCHDOG FAULT DETECTION
	# --------------------------------------------------
	# Returns 1 if latest ac_current_watchdog log entry reports zero_current, 0 otherwise
	if ($var eq 'ac_fault') {
		my $sth = $dbh->prepare(q[
			SELECT param
			FROM log
			WHERE serial = ?
			  AND function = 'ac_current_watchdog'
			ORDER BY unix_time DESC, id DESC
			LIMIT 1
		]);
		$sth->execute($serial);
		my ($param) = $sth->fetchrow_array;

		return (defined $param && $param =~ /^error=zero_current\b/i) ? 1 : 0;
	}

	# --------------------------------------------------
	# VALVE STATE (already anti-hysteresis filtered upstream)
	# --------------------------------------------------
	# This value is precomputed by check_delayed_valve_closed()
	# and represents a *stable* interpretation:
	#   1 = closed (stable)
	#   0 = open
	#   undef = still transitioning (handled earlier)
	if ($var eq 'closed') {
		return $alarm->{closed_status};
	}

	# --------------------------------------------------
	# LEAKAGE DETECTION (time-filtered flow)
	# --------------------------------------------------
	# This implements temporal hysteresis:
	#   flow must be > 0 continuously for leakage_delay seconds
	#
	# Returns:
	#   0     → no leakage (or not stable yet)
	#   >0    → leakage (actual flow value)
	#
	# NOTE: returns FLOW VALUE, not boolean
	if ($var eq 'leakage') {

		# Only allow leakage evaluation if valve state is confirmed as
		# stably CLOSED (i.e. passed hysteresis check via check_delayed_valve_closed()).
		# Reject:
		#   - undef → valve still transitioning (not stable yet)
		#   - 0     → valve is open or invalid state
		# Accept only:
		#   - 1     → stable closed state

		unless (defined $alarm->{closed_status} && $alarm->{closed_status} == 1) {
			return 0;
		}

		my $now = time();

		my $alarm_id = $alarm->{id};

		my $sth2 = $dbh->prepare(q[
			SELECT leak_since
			FROM alarms
			WHERE id = ?
		]);

		$sth2->execute($alarm_id);

		my ($since) = $sth2->fetchrow_array;

		my $sth = $dbh->prepare(qq[
			SELECT flow
			FROM samples_cache
			WHERE serial = ?
			ORDER BY unix_time DESC
			LIMIT 1
		]);

		$sth->execute($serial);

		my ($flow) = $sth->fetchrow_array;

		$flow ||= 0;

		if ($flow <= 0) {

			$dbh->do(q[
				UPDATE alarms
				SET leak_since = NULL
				WHERE id = ?
			], undef, $alarm_id);

			return 0;
		}

		if (!$since || $since !~ /^\d+$/) {

			$dbh->do(q[
				UPDATE alarms
				SET leak_since = ?
				WHERE id = ?
			], undef, $now, $alarm_id);

			return 0;
		}

		return ($now - $since >= $cfg->{leakage_delay})
			? $flow
			: 0;
	}

	# --------------------------------------------------
	# DAILY DELTA CALCULATIONS (volume / energy)
	# --------------------------------------------------
	# Computes usage over last 24h (minus delay window)
	#
	# Why subtract delay?
	# → Aligns with valve hysteresis so we don't include
	#   unstable transition periods in calculations.
	#
	# Uses "first value" and "last value" approach:
	#   delta = last - first
	if ($var eq 'volume_day' or $var eq 'energy_day') {

		my $column = $var eq 'volume_day' ? 'volume' : 'energy';

		# Extend window backwards by valve delay to avoid edge effects
		my $delay = $alarm_config->{$serial}->{valve_close_delay} // VALVE_CLOSE_DELAY;
		my $since = time() - 86400 - $delay;

		# --------------------------------------
		# STEP 1: Get earliest value in window
		# --------------------------------------
		my $sth = $dbh->prepare(qq[
			SELECT $column
			FROM samples_cache
			WHERE serial = ?
			AND unix_time > ?
			ORDER BY unix_time ASC
			LIMIT 1
		]);

		$sth->execute($serial, $since);
		my ($first_val) = $sth->fetchrow_array;
		$first_val = 0 unless defined $first_val;

		# --------------------------------------
		# STEP 2: Get latest value in window
		# --------------------------------------
		$sth = $dbh->prepare(qq[
			SELECT $column
			FROM samples_cache
			WHERE serial = ?
			AND unix_time > ?
			ORDER BY unix_time DESC
			LIMIT 1
		]);

		$sth->execute($serial, $since);
		my ($last_val) = $sth->fetchrow_array;
		$last_val = 0 unless defined $last_val;

		# --------------------------------------
		# STEP 3: Compute delta
		# --------------------------------------
		my $delta = $last_val - $first_val;

		# Protect against counter reset / rollover
		# (e.g. meter restart or overflow)
		$delta = 0 if $delta < 0;

		return $delta + 0; # force numeric
	}

	# --------------------------------------------------
	# SCHEMA-BASED SENSOR RESOLUTION (samples_cache)
	# --------------------------------------------------
	# If the variable matches a real column in samples_cache,
	# it is resolved from historical sensor data.
	#
	# Resolution method:
	#   - fetch last 5 samples for the variable
	#   - compute median (robust against spikes/outliers)
	#
	# Behavior rules:
	#   - if no rows exist → return "$var" (leave for eval)
	#   - if values are all NULL → return "$var"
	#   - otherwise → return numeric median value
	#
	# This ensures:
	#   - safe fallback to expression evaluation
	#   - stable sensor smoothing
	#   - no hard failure on missing data
	if ($samples_cache_fields->{$var}) {

		my $sth = $dbh->prepare(qq[
			SELECT `$var`
			FROM samples_cache
			WHERE serial = ?
			ORDER BY unix_time DESC
			LIMIT 5
		]);

		$sth->execute($serial);
		my $rows = $sth->fetchall_arrayref;

		# If no data exists, return 0 as default
		return 0 unless @$rows;

		# Extract numeric values, ignore NULLs
		my @values = map {
			defined $_->[0] ? $_->[0] + 0.0 : ()
		} @$rows;

		# If no valid numeric values, pass-through
		return "\$$var" unless @values;

		my $median_val = median(@values);

		# Use median: robust against spikes / outliers
		return $median_val + 0.0;
	}

	# --------------------------------------------------
	# UNKNOWN VARIABLE → PASS THROUGH
	# --------------------------------------------------
	# Let Perl sandbox evaluate it as a native variable
	return "\$$var";
}

# --------------------------
# ALARM HANDLER
# --------------------------
# Manages state changes, snooze, and exponential backoff for notifications
sub handle_alarm {
	my ($alarm, $state, $down, $up, $snooze_auth_key) = @_;

	# Basic context
	my $serial = $alarm->{serial};
	my $cfg = $alarm_config->{$serial};

	# Quote ID and snooze key for safe SQL usage
	my $id         = $dbh->quote($alarm->{id});
	my $quoted_key = $dbh->quote($snooze_auth_key);
	my $now        = time();

	# Number of times this alarm has been triggered (used for backoff logic)
	my $count = $alarm->{alarm_count} || 0;

	# ==================================================
	# ALARM ACTIVE STATE (condition is TRUE)
	# ==================================================
	if ($state) {
		# Determine whether exponential backoff should be used
		# Disabled if repeat interval is very large (>= 1 day)
		my $use_backoff = ($alarm->{exp_backoff_enabled} && $alarm->{repeat} < 86400) ? 1 : 0;

		# If the alarm fluctuates back to active, clear any pending recovery timer
		if (defined $alarm->{clear_pending_since}) {
			$dbh->do(qq[ UPDATE alarms SET clear_pending_since = NULL WHERE id=$id ]);
			$alarm->{clear_pending_since} = undef;
		}

		# --------------------------------------------------
		# FIRST ACTIVATION (alarm transitions from 0 → 1)
		# --------------------------------------------------
		if ($alarm->{alarm_state} == 0) {
			# Send initial alarm notification immediately
			sms_send($alarm, $down);
			push_send($alarm, $down, 1, $snooze_auth_key);

			# Reset counter to 1 (first occurrence)
			$count = 1;

			# Persist new alarm state in DB
			$dbh->do(qq[
				UPDATE alarms
				SET alarm_state=1,
					last_notification=$now,
					alarm_count=$count,
					snooze_auth_key=$quoted_key
				WHERE id=$id
			]);

		# --------------------------------------------------
		# REPEATED NOTIFICATIONS (alarm already active)
		# --------------------------------------------------
		} elsif ($alarm->{repeat}) {

			my $interval;

			# Apply exponential backoff after N initial notifications
			# Example:
			#   repeat = 60s, initial_no_backoff = 2
			#   → 60s, 60s, 120s, 240s, 480s, ...
			if ($use_backoff && $count >= $cfg->{initial_no_backoff}) {
				$interval = $alarm->{repeat} * (2 ** ($count - $cfg->{initial_no_backoff}));

				# Cap interval to 24 hours to avoid excessive silence
				$interval = 86400 if $interval > 86400; # Cap at 24h
			} else {
				# Fixed repeat interval (no backoff yet)
				$interval = $alarm->{repeat};
			}

			# Only proceed with notification logic if we are outside the snooze window
			# This keeps the DB "frozen" (no count increase, no timestamp update) while snoozed
			if (($alarm->{last_notification} + $interval + $alarm->{snooze}) < $now) {
				# Send repeated alarm notification
				sms_send($alarm, $down);
				push_send($alarm, $down, 1, $snooze_auth_key);

				# Increment occurrence count (affects future backoff)
				$count++;

				# Persist updated state
				$dbh->do(qq[
					UPDATE alarms
					SET last_notification=$now,
						alarm_state=1,
						alarm_count=$count,
						snooze=0,
						snooze_auth_key=$quoted_key
					WHERE id=$id
				]);
			}
		}

	# ==================================================
	# ALARM CLEARING STATE (condition is FALSE)
	# ==================================================
	} else {
		# Check when the system first observed a "normal" condition
		my $since = $alarm->{clear_pending_since};

		# --------------------------------------------------
		# STEP 1: Start clear timer
		# --------------------------------------------------
		# If this is the first time we see a normal state,
		# start a timer instead of clearing immediately.
		# Only begin clear hysteresis if alarm is currently active
		if ($alarm->{alarm_state} == 1 && !defined $since) {

			$dbh->do(qq[
				UPDATE alarms
				SET
					clear_pending_since = ?,
					snooze = 0
				WHERE id = $id
			], undef, $now);

			# Update local state for immediate step 2 evaluation if delay is 0
			$since = $now;
			$alarm->{clear_pending_since} = $now;
		}

		# --------------------------------------------------
		# STEP 2: Enforce stability window
		# --------------------------------------------------
		# Only clear alarm if condition has remained normal
		# continuously for alarm_clear_delay seconds
		# Bypass the 10-minute delay for $offline and $ac_fault alarms so they recover instantly
		my $is_instant_clear = ($alarm->{condition} =~ /\$(?:offline|ac_fault)\b/);
		my $delay = $is_instant_clear ? 0 : $cfg->{alarm_clear_delay};

		if (defined $since && ($now - $since) < $delay) {
			return; # still within hysteresis window → do nothing
		}

		# --------------------------------------------------
		# STEP 3: Clear alarm if it was previously active
		# --------------------------------------------------
		if ($alarm->{alarm_state} == 1) {

			# Send "recovery" / "back to normal" notification
			sms_send($alarm, $up);
			push_send($alarm, $up, 0);

			# Reset alarm state in DB
			# including clear_pending_since to NULL so it doesn't leak into the next alarm event months later
			$dbh->do(qq[
				UPDATE alarms
				SET alarm_state=0,
					alarm_count=0,
					snooze=0,
					snooze_auth_key=NULL,
					clear_pending_since=NULL
				WHERE id=$id
			]);
		}
	}
}

# --------------------------------------------------
# TIME WINDOW GATE (ALARM SCHEDULING)
# --------------------------------------------------
# Determines whether an alarm is allowed to evaluate
# based on a daily active time window in a specific timezone.
#
# Uses:
#   - active_from_sec / active_to_sec (seconds since midnight)
#   - timezone (IANA timezone, DST-safe via DateTime)
#
# Supports:
#   - normal windows (e.g. 05:00 → 14:00)
#   - overnight windows (e.g. 22:00 → 06:00)
#
# Return:
#   1 = inside allowed window (or no window defined)
#   0 = outside window or misconfigured
# --------------------------------------------------
sub process_active_window {
	my ($alarm) = @_;

	my $now = time();

	# no window = always active
	return 1 unless defined $alarm->{active_from_sec}
		&& defined $alarm->{active_to_sec};

	# missing timezone is a configuration error
	if (!$alarm->{timezone}) {
		log_warn("ALARM:$alarm->{id} missing timezone, disabling time window check");
		return 0;
	}

	# convert epoch → local time (DST handled automatically)
	my $dt = DateTime->from_epoch(epoch => $now);
	$dt->set_time_zone($alarm->{timezone});

	my $now_sec =
		$dt->hour * 3600 +
		$dt->minute * 60 +
		$dt->second;

	my $from = $alarm->{active_from_sec};
	my $to   = $alarm->{active_to_sec};

	# invalid configuration guard
	if (!defined $from || !defined $to || $from < 0 || $to < 0 || $from >= 86400 || $to >= 86400) {
		log_warn("ALARM:$alarm->{id} invalid active window ($from,$to), ignoring window constraint");
		return 1;
	}

	# compute current state
	my $cur_state;

	# normal window (e.g. 05:00 → 14:00)
	if ($from <= $to) {
		$cur_state = ($now_sec >= $from && $now_sec <= $to) ? 1 : 0;
	}
	# overnight window (e.g. 22:00 → 06:00)
	else {
		$cur_state = ($now_sec >= $from || $now_sec <= $to) ? 1 : 0;
	}

	# previous DB state
	my $prev_state = $alarm->{in_active_window};

	# --------------------------------------------------
	# FIRST TIME INITIALIZATION
	# --------------------------------------------------
	if (!defined $prev_state) {

		$dbh->do(q[
			UPDATE alarms
			SET in_active_window = ?
			WHERE id = ?
		], undef, $cur_state ? 1 : 0, $alarm->{id});

		return $cur_state;
	}

	# --------------------------------------------------
	# 0 → 1 TRANSITION (ENTER ACTIVE WINDOW)
	# --------------------------------------------------
	if (!$prev_state && $cur_state) {

		# Reset counter
		$dbh->do(q[
			UPDATE alarms
			SET
				in_active_window = 1,
				alarm_count = 1
			WHERE id = ?
		], undef, $alarm->{id});

		log_debug("Entered active window → reset alarm_count", {
			-custom_tag => "ALARM:$run_id:$alarm->{serial}:$alarm->{id}"
		});

		return 1;
	}

	# --------------------------------------------------
	# 1 → 0 TRANSITION (EXIT ACTIVE WINDOW)
	# --------------------------------------------------
	if ($prev_state && !$cur_state) {

		$dbh->do(q[
			UPDATE alarms
			SET in_active_window = 0
			WHERE id = ?
		], undef, $alarm->{id});
	}

	# --------------------------------------------------
	# NO TRANSITION
	# --------------------------------------------------
	return $cur_state;
}

# --------------------------
# SMS
# --------------------------
sub sms_send {
	my ($alarm, $msg) = @_;

	# Skip if SMS is explicitly disabled for this alarm
	return if defined $alarm->{sms_enabled} && !$alarm->{sms_enabled};

	my $to = $alarm->{sms_notification};
	return unless $to;
	return unless $msg;

	my $user_sth = $dbh->prepare(qq[
		SELECT alarm_enabled
		FROM users
		WHERE phone = ?
		LIMIT 1
	]);

	# Split comma-separated targets and normalize each token FIRST
	for my $raw_phone (split /\s*,\s*/, $to) {
		next unless defined $raw_phone && length $raw_phone;

		my $phone_obj = Nabovarme::Number::Phone->new($raw_phone);
		my $target_phone = ($phone_obj && $phone_obj->is_valid) ? $phone_obj->compact : $raw_phone;

		if ($phone_obj && $phone_obj->is_valid) {
			$user_sth->execute($target_phone);
			my ($user_alarm_enabled) = $user_sth->fetchrow_array;

			# Skip recipient if user exists in DB and alarm_enabled is false (0)
			if (defined $user_alarm_enabled && !$user_alarm_enabled) {
				log_debug("SMS to $target_phone suppressed (users.alarm_enabled is false)");
				next;
			}
		}

		log_debug("SMS -> $target_phone: $msg");
		send_notification($target_phone, $msg);
	}
}

# --------------------------
# WEB PUSH HANDLER
# --------------------------
sub push_send {
	my ($alarm, $msg, $is_active, $snooze_key) = @_;

	return if defined $alarm->{push_enabled} && !$alarm->{push_enabled};

	my $to = $alarm->{sms_notification};
	return unless $to;
	return unless $msg;

	my $serial   = $alarm->{serial};
	my $alarm_id = $alarm->{id};

	my %parsed = Nabovarme::Push::format_push_message($msg);
	my $clean_body = defined $parsed{body} && $parsed{body} ne '' ? $parsed{body} : $msg;

	my $title = $clean_body;
	if ($clean_body =~ /^([^,(\n\r]+)/) {
		$title = $1;
		$title =~ s/\s+$//;
	}

	my $url = "/notifications.html";
	if ($is_active && $alarm_id) {
		$url = "/notifications.html?alarm_id=" . $alarm_id;
		if (defined $snooze_key && $snooze_key ne '') {
			$url .= "&key=" . URI::Escape::uri_escape($snooze_key);
		}
	}

	my %push_payload = (
		alarm_id => $alarm_id,
		title    => $title,
		body     => $clean_body,
		url      => $url,
		tag      => "alarm-$serial-$alarm_id",
		renotify => JSON::true,
		urgency  => $is_active ? 'high' : 'normal',
	);
	$push_payload{detail_url} = $parsed{detail_url} if defined $parsed{detail_url} && $parsed{detail_url} ne '';

	if ($is_active) {
		$push_payload{requireInteraction} = JSON::true;
		$push_payload{vibrate} = [500, 250, 500, 250, 500];

		my @actions = (
			{ action => "view", title => "Notifications", url => $url }
		);
		if (defined $parsed{detail_url} && $parsed{detail_url} ne '') {
			push @actions, { action => "detail", title => "Details", url => $parsed{detail_url} };
		}
		$push_payload{actions} = \@actions;
	} else {
		$push_payload{vibrate} = [100, 50, 100];
	}

	my $user_sth = $dbh->prepare(qq[
		SELECT alarm_enabled
		FROM users
		WHERE phone = ?
		LIMIT 1
	]);

	# Split comma-separated targets and normalize each token FIRST
	for my $raw_phone (split /\s*,\s*/, $to) {
		next unless defined $raw_phone && length $raw_phone;

		my $phone_obj = Nabovarme::Number::Phone->new($raw_phone);
		my $target_phone = ($phone_obj && $phone_obj->is_valid) ? $phone_obj->compact : $raw_phone;

		# Now $target_phone is ALWAYS "+4588888888" matching users.phone & push_subscriptions.phone
		if ($phone_obj && $phone_obj->is_valid) {
			$user_sth->execute($target_phone);
			my ($user_alarm_enabled) = $user_sth->fetchrow_array;

			if (defined $user_alarm_enabled && !$user_alarm_enabled) {
				log_debug("Push to $target_phone suppressed (users.alarm_enabled is false)");
				next;
			}
		}

		my $push_count = Nabovarme::Push->send_notification_to_phone($target_phone, \%push_payload);
		log_debug("Push -> $target_phone: Sent to $push_count devices") if $push_count > 0;
	}
}

sub generate_snooze_key {
	return join('', map { sprintf("%02x", irand(256)) } 1..8);
}
