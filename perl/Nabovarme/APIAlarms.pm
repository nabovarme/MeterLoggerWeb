package Nabovarme::APIAlarms;

use strict;
use warnings;
use utf8;
use Apache2::RequestRec ();
use Apache2::RequestIO ();
use Apache2::Const -compile => qw(
	OK
	HTTP_BAD_REQUEST
	HTTP_FORBIDDEN
	HTTP_NOT_FOUND
	HTTP_SERVICE_UNAVAILABLE
	HTTP_INTERNAL_SERVER_ERROR
);
use JSON qw(encode_json decode_json);
use Digest::SHA qw(sha256_hex);
use DBI;
use HTTP::Date qw(time2str);

use Nabovarme::Db;
use Nabovarme::Admin;
use Nabovarme::AlarmEvaluator;
use Nabovarme::Utils qw(log_warn);

sub generate_snooze_auth_key {
	my ($serial) = @_;
	my $entropy = join ':', time(), $$, rand(), rand(), ($serial // '');
	return sha256_hex($entropy);
}

sub handler {
	my $r = shift;
	my $dbh = Nabovarme::Db->my_connect;

	unless ($dbh) {
		$r->err_headers_out->set('Retry-After' => '60');
		return Apache2::Const::HTTP_SERVICE_UNAVAILABLE;
	}

	$r->content_type("application/json; charset=utf-8");

	my $method = $r->method;

	# --- POST: Create new alarm (admin for serial required) ---
	if ($method eq 'POST') {
		$r->headers_out->set('Cache-Control' => 'no-cache, no-store, must-revalidate');

		my $admin = Nabovarme::Admin->new;
		my $body = '';
		my $len = $r->headers_in->{'Content-Length'} || 0;
		$r->read($body, $len) if $len > 0;

		my $fdat = eval { decode_json($body) };
		if ($@ || ref $fdat ne 'HASH') {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Invalid JSON payload" }));
			return Apache2::Const::OK;
		}

		my $serial = $fdat->{serial} // '';
		$serial =~ s/^\s+|\s+$//g;
		unless ($serial ne '') {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Missing serial" }));
			return Apache2::Const::OK;
		}

		my $is_admin = eval { $admin->cookie_is_admin_for_serial($r, $serial) };
		if ($@) {
			log_warn("[APIAlarms] Permission check error for serial '$serial': $@");
		}
		unless ($is_admin) {
			$r->status(Apache2::Const::HTTP_FORBIDDEN);
			$r->print(encode_json({ success => 0, error => "Forbidden: Admin permission required" }));
			return Apache2::Const::OK;
		}

		my $meter_exists = $dbh->selectrow_array(
			q[SELECT 1 FROM meters WHERE serial = ? LIMIT 1],
			undef, $serial
		);
		unless ($meter_exists) {
			$r->status(Apache2::Const::HTTP_NOT_FOUND);
			$r->print(encode_json({ success => 0, error => "Meter not found for serial" }));
			return Apache2::Const::OK;
		}

		my $condition = $fdat->{condition} // '';
		$condition =~ s/^\s+|\s+$//g;
		unless ($condition ne '') {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Missing condition" }));
			return Apache2::Const::OK;
		}

		my $enabled          = $fdat->{enabled} ? 1 : 0;
		my $sms_enabled      = defined $fdat->{sms_enabled}  ? ($fdat->{sms_enabled}  ? 1 : 0) : 1;
		my $push_enabled     = defined $fdat->{push_enabled} ? ($fdat->{push_enabled} ? 1 : 0) : 0;
		my $sms_notification = $fdat->{sms_notification} // '';
		my $repeat           = int($fdat->{repeat} // 0);
		my $default_snooze   = int($fdat->{default_snooze} // 1800);
		my $up_message       = $fdat->{up_message}   // 'normal';
		my $down_message     = $fdat->{down_message} // 'alarm';
		my $comment          = $fdat->{comment}      // '';
		my $timezone         = $fdat->{timezone}     // 'Europe/Copenhagen';
		$timezone =~ s/^\s+|\s+$//g;
		$timezone = 'Europe/Copenhagen' if $timezone eq '';

		my $active_from_sec  = Nabovarme::APIAlarmDetail::hhmm_to_sec($fdat->{active_from});
		my $active_to_sec    = Nabovarme::APIAlarmDetail::hhmm_to_sec($fdat->{active_to});
		my $snooze_auth_key  = generate_snooze_auth_key($serial);

		my $new_id;
		eval {
			$dbh->do(q[
				INSERT INTO alarms (
					serial,
					enabled,
					`condition`,
					condition_state,
					alarm_state,
					`repeat`,
					default_snooze,
					snooze_auth_key,
					sms_notification,
					sms_enabled,
					push_enabled,
					down_message,
					up_message,
					active_from_sec,
					active_to_sec,
					timezone,
					`comment`
				) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			], undef,
				$serial, $enabled, $condition, $repeat, $default_snooze,
				$snooze_auth_key, $sms_notification, $sms_enabled, $push_enabled,
				$down_message, $up_message, $active_from_sec, $active_to_sec,
				$timezone, $comment
			);
			$new_id = $dbh->last_insert_id(undef, undef, 'alarms', undef);
		};

		if ($@ || !$new_id) {
			log_warn("[APIAlarms] Failed to create alarm for serial '$serial': $@");
			$r->status(Apache2::Const::HTTP_INTERNAL_SERVER_ERROR);
			$r->print(encode_json({ success => 0, error => "Failed to create alarm" }));
			return Apache2::Const::OK;
		}

		my $sth = $dbh->prepare(q[
			SELECT alarms.*, meters.info
			FROM alarms
			LEFT JOIN meters ON alarms.serial = meters.serial
			WHERE alarms.id = ?
		]);
		$sth->execute($new_id);
		my $created = $sth->fetchrow_hashref;

		if ($created && $enabled) {
			eval {
				my $eval_res = Nabovarme::AlarmEvaluator::evaluate_condition($dbh, $created);
				$dbh->do(q[
					UPDATE alarms
					SET condition_state = ?, condition_error = ?, condition_warning = ?
					WHERE id = ?
				], undef,
					$eval_res->{condition_state},
					$eval_res->{condition_error},
					$eval_res->{condition_warning},
					$new_id
				);
				$created->{condition_state}   = $eval_res->{condition_state};
				$created->{condition_error}   = $eval_res->{condition_error};
				$created->{condition_warning} = $eval_res->{condition_warning};
			};
		}

		$r->print(encode_json({
			success => 1,
			id      => int($new_id),
			alarm   => $created,
		}));
		return Apache2::Const::OK;
	}

	# --- GET: Existing list response ---
	unless ($method eq 'GET') {
		$r->status(Apache2::Const::HTTP_BAD_REQUEST);
		$r->print(encode_json({ success => 0, error => "Unsupported HTTP method" }));
		return Apache2::Const::OK;
	}

	# Cache for 60 seconds
	$r->headers_out->set('Cache-Control' => 'max-age=60, public');
	$r->headers_out->set('Expires' => time2str(time + 60));
	$r->err_headers_out->add("Access-Control-Allow-Origin" => '*');

	my @response;

	# Fetch groups except orphans
	my $sth = $dbh->prepare(q[
		SELECT id, `group` FROM meter_groups ORDER BY `id`
	]);
	$sth->execute;

	while (my $group = $sth->fetchrow_hashref) {
		my $group_id = $dbh->quote($group->{id});

		# Fetch alarms for this group
		my $sth_alarms = $dbh->prepare(qq[
			SELECT alarms.*, meters.info
			FROM alarms
			JOIN meters ON alarms.serial = meters.serial
			WHERE meters.group = $group_id
			ORDER BY meters.info ASC, alarms.enabled DESC, alarms.condition_state DESC, alarms.sms_notification ASC
		]);
		$sth_alarms->execute;

		next unless $sth_alarms->rows;

		my @alarms;
		while (my $d = $sth_alarms->fetchrow_hashref) {
			push @alarms, prepare_alarm_data($d);
		}

		push @response, {
			group_name => $group->{group},
			alarms     => \@alarms
		};
	}

	# Fetch orphan alarms (no corresponding meter)
	my $sth_orphans = $dbh->prepare(q[
		SELECT alarms.*
		FROM alarms
		LEFT JOIN meters ON alarms.serial = meters.serial
		WHERE meters.serial IS NULL
		ORDER BY alarms.condition_state DESC, alarms.sms_notification ASC
	]);
	$sth_orphans->execute;

	if ($sth_orphans->rows) {
		my @orphans;
		while (my $d = $sth_orphans->fetchrow_hashref) {
			push @orphans, prepare_alarm_data($d);
		}

		push @response, {
			group_name => "Orphans",
			alarms     => \@orphans
		};
	}

	$r->print(encode_json(\@response));
	return Apache2::Const::OK;
}

sub prepare_alarm_data {
	my ($alarm) = @_;

	return {
		id               => $alarm->{id} // '',
		serial           => $alarm->{serial} // '',
		info             => $alarm->{info} // '',
		alarm_state      => $alarm->{alarm_state} // '',
		condition_state  => $alarm->{condition_state} // '',
		enabled          => $alarm->{enabled} // '',
		in_active_window => $alarm->{in_active_window} // '',
		condition        => $alarm->{condition} // '',
		condition_error  => $alarm->{condition_error} // '',
		sms_notification => $alarm->{sms_notification} // '',
		comment          => $alarm->{comment} // '',
		repeat           => $alarm->{repeat} // '',
		snooze           => $alarm->{snooze} // '',
		active_from_sec  => $alarm->{active_from_sec} // '',
		active_to_sec    => $alarm->{active_to_sec} // '',
		timezone         => $alarm->{timezone} // '',
	};
}

1;

__END__
