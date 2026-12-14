#!/usr/bin/perl -w

# Perl script to sync auto-alarms from alarms_auto to alarms table
# Run once; suitable for cron execution
# Deletes alarms where the meter no longer exists and updates existing alarms if the template changed

use strict;
use DBI;

use Nabovarme::Db;
use Nabovarme::Utils;

$| = 1;  # Autoflush STDOUT

# Connect to MySQL database
my $dbh = Nabovarme::Db->my_connect or log_die("Can't connect to DB: $!");
$dbh->{'mysql_auto_reconnect'} = 1;
$dbh->{'AutoCommit'} = 0;   # Disable AutoCommit for transaction
$dbh->{'RaiseError'} = 1;   # Raise exceptions on errors

log_info("Connected to DB");

# Run sync once
eval {
	sync_auto_alarms();
	$dbh->commit;
};
if ($@) {
	warn "[".localtime()."] Error during auto-alarm sync: $@\n";
	$dbh->rollback;
}

$dbh->disconnect;

# -------------------------------
# Sync auto-alarms into alarms
# -------------------------------
sub sync_auto_alarms {
	log_info("Starting auto-alarm sync...");

	# Delete alarms for serials that no longer exist
	my $deleted = $dbh->do(q{
		DELETE FROM alarms
		WHERE serial NOT IN (SELECT serial FROM meters)
	});

	my $num_deleted = ($deleted && $deleted eq '0E0') ? 0 : $deleted;
	log_info("Deleted $num_deleted alarms with missing meters");

	# Delete alarms whose auto template no longer exists OR is disabled
	my $deleted_auto = $dbh->do(q{
		DELETE FROM alarms
		WHERE auto_id IS NOT NULL
			AND auto_id NOT IN (
				SELECT id FROM alarms_auto WHERE enabled = 1
			)
	});

	my $num_deleted_auto = ($deleted_auto && $deleted_auto eq '0E0') ? 0 : $deleted_auto;
	log_info("Deleted $num_deleted_auto alarms with missing/disabled auto templates");

	# Fetch all enabled auto alarms
	my $sth_aa = $dbh->prepare("SELECT * FROM alarms_auto WHERE enabled=1");
	$sth_aa->execute;

	# Fetch all enabled meters
	my $sth_m = $dbh->prepare("
		SELECT serial, valve_installed, sw_version
		FROM meters
		WHERE enabled=1
	");
	$sth_m->execute;

	# Process each auto alarm
	while (my $aa = $sth_aa->fetchrow_hashref) {

		# Process each meter
		while (my $m = $sth_m->fetchrow_hashref) {

			my $serial = $m->{serial};

			# Skip if serial is missing or empty
			next unless defined $serial && length $serial;

			# Skip leakage/closed alarms if valve is NOT installed
			if (
				(!$m->{valve_installed})
				&& defined $aa->{condition}
				&& (
					$aa->{condition} =~ /\$leakage/
					|| $aa->{condition} =~ /\$closed/
				)
			) {
				next;
			}

			# Skip AC current watchdog alarms if meter does not have CURRENT_SENSE firmware
			if (
				defined $aa->{condition}
				&& $aa->{condition} =~ /\$ac_current_fault\b/
				&& (!defined $m->{sw_version} || $m->{sw_version} !~ /CURRENT_SENSE/)
			) {
				next;
			}

			# Check if the alarm already exists for this serial and auto_id
			my ($exists) = $dbh->selectrow_array(
				"SELECT 1 FROM alarms WHERE serial=? AND auto_id=?",
				undef, $serial, $aa->{id}
			);

			if ($exists) {

				# Update the alarm to reflect changes in the template
				$dbh->do(q[
					UPDATE alarms
					SET
						`condition` = ?,
						`down_message` = ?,
						`up_message` = ?,
						`repeat` = ?,
						`default_snooze` = ?,
						`sms_notification` = ?,
						`comment` = ?,
						`active_from_sec` = ?,
						`active_to_sec` = ?,
						`sms_enabled` = ?,
						`push_enabled` = ?
					WHERE serial = ? AND auto_id = ? AND ignore_auto_update = 0
				], undef,
					$aa->{condition},
					$aa->{down_message} || 'alarm',
					$aa->{up_message}   || 'normal',
					$aa->{repeat}       || 0,
					$aa->{default_snooze} || 1800,
					$aa->{sms_notification} || '',
					$aa->{description} || '',
					$aa->{active_from_sec},
					$aa->{active_to_sec},
					defined $aa->{sms_enabled}  ? $aa->{sms_enabled}  : 1,
					defined $aa->{push_enabled} ? $aa->{push_enabled} : 0,
					$serial, $aa->{id}
				);

				log_info("Updated auto-alarm for serial $serial from template $aa->{id}");

			} else {

				# Insert new alarm, using description for comment and sms_notification
				$dbh->do(q[
					INSERT INTO alarms (
						`serial`, `condition`, `down_message`, `up_message`,
						`repeat`, `default_snooze`, `enabled`, `auto_id`,
						`sms_notification`, `comment`, `ignore_auto_update`,
						`active_from_sec`, `active_to_sec`,
						`sms_enabled`, `push_enabled`
					)
					VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, ?, ?, ?, ?)
				], undef,
					$serial,
					$aa->{condition},
					$aa->{down_message} || 'alarm',
					$aa->{up_message}   || 'normal',
					$aa->{repeat}       || 0,
					$aa->{default_snooze} || 1800,
					$aa->{id},
					$aa->{sms_notification} || '',
					$aa->{description} || '',
					$aa->{active_from_sec},
					$aa->{active_to_sec},
					defined $aa->{sms_enabled}  ? $aa->{sms_enabled}  : 1,
					defined $aa->{push_enabled} ? $aa->{push_enabled} : 0
				);

				log_info("Created auto-alarm for serial $serial from template $aa->{id}");

			}
		}

		# Reset meters statement handle so it can be iterated again for the next auto alarm
		$sth_m->execute;
	}

	log_info("Auto-alarm sync complete.");
}
