package Nabovarme::Admin;

use strict;
use warnings;
use DBI;
use Sys::Syslog;

use Nabovarme::Db;
use Nabovarme::MQTT_RPC;
use Nabovarme::Number::Phone;

use Exporter 'import';
our @EXPORT_OK = qw(normalize_amount);

sub new {
	my $class = shift;

	my $self = {};
	$self->{dbh} = Nabovarme::Db->my_connect || die $!;

	$self->{mqtt_rpc} = new Nabovarme::MQTT_RPC;
	$self->{mqtt_rpc}->connect() || die $!;

	return bless $self, $class;
}

sub phone_is_admin {
	my ($self, $phone) = @_;
	return 0 unless defined $phone && $phone ne '';

	my $normalized = $phone;
	my $phone_obj = Nabovarme::Number::Phone->new($phone);
	if ($phone_obj && $phone_obj->is_valid) {
		$normalized = $phone_obj->compact || $phone;
	}

	my $sth = $self->{dbh}->prepare(q[
		SELECT 1
		FROM users
		WHERE (phone = ? OR FIND_IN_SET(?, phone) > 0)
		  AND admin_group IS NOT NULL
		  AND admin_group != ''
		LIMIT 1
	]);
	$sth->execute($normalized, $normalized);

	return $sth->fetchrow_array ? 1 : 0;
}

sub cookie_is_signed_in {
	my ($self, $r) = @_;

	my $passed_cookie = $r->headers_in->{Cookie} || '';
	my ($passed_cookie_token) = $passed_cookie =~ /auth_token=([^;]+)/;

	return 0 unless $passed_cookie_token;

	my $quoted_passed_cookie_token = $self->{dbh}->quote($passed_cookie_token);

	my $sth = $self->{dbh}->prepare(qq[
		SELECT `sms_auth`.phone
		FROM `sms_auth`
		WHERE `sms_auth`.cookie_token LIKE $quoted_passed_cookie_token
			AND `sms_auth`.auth_state = 'sms_code_verified'
		LIMIT 1
	]);

	$sth->execute;

	if (my $d = $sth->fetchrow_hashref) {
		$self->{user_agent} = $r->headers_in->{'User-Agent'};
		return 1;
	}

	$self->{user_agent} = $r->headers_in->{'User-Agent'};

	return 0;
}

sub cookie_is_admin {
	my ($self, $r) = @_;

	my $passed_cookie = $r->headers_in->{Cookie} || '';
	my ($passed_cookie_token) = $passed_cookie =~ /auth_token=([^;]+)/;

	return 0 unless $passed_cookie_token;

	my $quoted_passed_cookie_token = $self->{dbh}->quote($passed_cookie_token);

	my $sth = $self->{dbh}->prepare(qq[
		SELECT `users`.username, `users`.admin_group
		FROM `users`, `sms_auth`
		WHERE `sms_auth`.cookie_token LIKE $quoted_passed_cookie_token
			AND `sms_auth`.auth_state = 'sms_code_verified'
			AND `users`.phone = `sms_auth`.phone
			AND `users`.admin_group IS NOT NULL
			AND `users`.admin_group != ''
		LIMIT 1
	]);

	$sth->execute;

	if (my $d = $sth->fetchrow_hashref) {
		$self->{user_agent} = $r->headers_in->{'User-Agent'};

		$self->{username}    = $d->{username};
		$self->{admin_group} = $d->{admin_group};

		return 1;
	}

	$self->{user_agent} = $r->headers_in->{'User-Agent'};

	return 0;
}

sub cookie_is_admin_for_serial {
	my ($self, $r, $serial) = @_;

	# capture the real client IP behind proxy once
	$self->{remote_addr} = $r->headers_in->{'X-Real-IP'}
	                    || $r->headers_in->{'X-Forwarded-For'}
	                    || $r->useragent_ip
	                    || $r->connection->remote_ip;

	my $passed_cookie = $r->headers_in->{Cookie} || '';
	my $passed_cookie_token;
	if ($passed_cookie) {
		($passed_cookie_token) = $passed_cookie =~ /auth_token=([^;]+)/;
	}

	my ($sth, $d);
	my $quoted_passed_cookie_token = $self->{dbh}->quote($passed_cookie_token);

	$sth = $self->{dbh}->prepare(qq[
		SELECT `users`.username, `users`.admin_group FROM `users`, `sms_auth`
			WHERE `sms_auth`.cookie_token LIKE $quoted_passed_cookie_token
				AND `sms_auth`.auth_state = 'sms_code_verified'
				AND `users`.phone = `sms_auth`.phone LIMIT 1
	]);

	$sth->execute;
	if ($d = $sth->fetchrow_hashref) {
		# user is admin
		my $username    = $d->{username};
		my $admin_group = $d->{admin_group};

		my $quoted_serial = $self->{dbh}->quote($serial);

		# check which groups it is admin for
		$sth = $self->{dbh}->prepare(qq[
			SELECT `group` FROM `meters` WHERE `serial` LIKE $quoted_serial LIMIT 1
		]);
		$sth->execute;
		if ($d = $sth->fetchrow_hashref) {
			if (grep(/^$d->{group}$/, split(/,\s*/, $admin_group))) {

				$self->{user_agent} = $r->headers_in->{'User-Agent'};

				# store authenticated admin context
				$self->{username}    = $username;
				$self->{admin_group} = $admin_group;

				warn $self->{remote_addr} . " \"" . $r->method() . " " . $r->uri() . "\" \"" .
					$r->headers_in->{'User-Agent'} .
					"\" allowing $username as admin for group $admin_group, serial $serial\n";

				return 1;
			}
		}
	}

	# failed admin check
	$self->{user_agent} = $r->headers_in->{'User-Agent'};

	warn $self->{remote_addr} . " \"" . $r->method() . " " . $r->uri() . "\" \"" .
		$r->headers_in->{'User-Agent'} .
		"\" passed cookie $passed_cookie_token is not logged in as admin - go away!";

	return 0;
}

# --- Get the latest verified phone for a cookie ---
sub phone_by_cookie {
	my ($self, $r) = @_;

	my $passed_cookie = $r->headers_in->{Cookie} || '';
	my ($cookie_token) = $passed_cookie =~ /auth_token=([^;]+)/;

	unless ($cookie_token) {
		warn "phone_by_cookie: no auth_token in Cookie header";
		return undef;
	}

	my $sth = $self->{dbh}->prepare(qq[
		SELECT phone
		FROM sms_auth
		WHERE cookie_token = ?
			AND auth_state = 'sms_code_verified'
		ORDER BY unix_time DESC
		LIMIT 1
	]);
	$sth->execute($cookie_token);

	my ($phone) = $sth->fetchrow_array;

	if ($phone) {
		my $phone_obj = Nabovarme::Number::Phone->new($phone);
		if ($phone_obj && $phone_obj->is_valid) {
			$phone = $phone_obj->compact || $phone;
		}
		$self->{auth_phone} = $phone;
		warn "phone_by_cookie: auth_phone = $phone";
		return $phone;
	}

	warn "phone_by_cookie: no verified phone found for cookie";
	return undef;
}

sub phones_by_group {
	my ($self, $group_id) = @_;

	unless (defined $group_id) {
		warn "phones_by_group: no group_id provided";
		return ();
	}

	my %phones;

	# phones from meters
	my $sth = $self->{dbh}->prepare(qq[
		SELECT sms_notification
		FROM meters
		WHERE `group` = ?
			AND sms_notification IS NOT NULL
			AND sms_notification != ''
	]);
	$sth->execute($group_id);

	while (my ($sms_notification) = $sth->fetchrow_array) {
		for my $phone (split /\s*,\s*/, $sms_notification) {
			if ($phone) {
				my $phone_obj = Nabovarme::Number::Phone->new($phone);
				if ($phone_obj && $phone_obj->is_valid) {
					my $compact = $phone_obj->compact;
					$phones{$compact || $phone} = 1;
				} else {
					$phones{$phone} = 1;
				}
			}
		}
	}

	# phones from alarms
	my $sth_alarms = $self->{dbh}->prepare(qq[
		SELECT a.sms_notification
		FROM alarms a
		JOIN meters m ON m.serial = a.serial
		WHERE m.`group` = ?
		  AND a.sms_notification IS NOT NULL
		  AND a.sms_notification != ''
	]);
	$sth_alarms->execute($group_id);

	while (my ($sms_notification) = $sth_alarms->fetchrow_array) {
		for my $phone (split /\s*,\s*/, $sms_notification) {
			if ($phone) {
				my $phone_obj = Nabovarme::Number::Phone->new($phone);
				if ($phone_obj && $phone_obj->is_valid) {
					my $compact = $phone_obj->compact;
					$phones{$compact || $phone} = 1;
				} else {
					$phones{$phone} = 1;
				}
			}
		}
	}

	my @phones = sort keys %phones;

	return @phones;
}

sub groups_by_cookie {
	my ($self, $r) = @_;

	# Step 1: get latest verified phone for cookie
	my $phone = $self->phone_by_cookie($r);

	unless ($phone) {
		warn "groups_by_cookie: no verified phone for cookie";
		return ();
	}

	# Step 2: get admin_group for this phone
	my $sth_groups = $self->{dbh}->prepare(qq[
		SELECT admin_group
		FROM users
		WHERE phone = ?
			AND admin_group IS NOT NULL
			AND admin_group != ''
		LIMIT 1
	]);
	$sth_groups->execute($phone);

	my ($admin_group) = $sth_groups->fetchrow_array;

	unless (defined $admin_group) {
		warn "groups_by_cookie: no admin_group for phone $phone";
		return ();
	}

	my @groups = split /\s*,\s*/, $admin_group;

	return @groups;
}

sub add_payment {
	my ($self, $serial, $type, $date, $info, $amount, $price) = @_;

	# helper function to parse amount from user input
	my $norm_amount = normalize_amount($amount);
	my $norm_price  = normalize_amount($price);

	my ($quoted_serial, $quoted_type, $quoted_unix_time, $quoted_info, $quoted_amount, $quoted_price);
	$quoted_serial    = $self->{dbh}->quote($serial);
	$quoted_type      = $self->{dbh}->quote($type);
	$quoted_unix_time = $self->{dbh}->quote($date);
	$quoted_info      = $self->{dbh}->quote($info);
	$quoted_amount    = $self->{dbh}->quote($norm_amount);
	$quoted_price     = $self->{dbh}->quote($norm_price);

	# quoted audit fields
	my $quoted_user  = $self->{dbh}->quote($self->{username});
	my $quoted_group = $self->{dbh}->quote($self->{admin_group});
	my $quoted_ip    = $self->{dbh}->quote($self->{remote_addr});
	my $quoted_ua    = $self->{dbh}->quote($self->{user_agent});

	# start transaction
	$self->{dbh}->{AutoCommit} = 0;

	eval {
		# insert payment
		$self->{dbh}->do(qq[
			INSERT INTO `accounts`
			(`payment_time`, `serial`, `type`, `info`, `amount`, `price`)
			VALUES ($quoted_unix_time, $quoted_serial, $quoted_type, $quoted_info, $quoted_amount, $quoted_price)
		]);

		# audit log (append-only, unix_time defaults to current UNIX timestamp)
		$self->{dbh}->do(qq[
			INSERT INTO `accounts_log`
			(`username`, `admin_group`, `serial`, `type`, `info`,
			 `amount`, `price`, `remote_addr`, `user_agent`)
			VALUES (
				$quoted_user, $quoted_group, $quoted_serial, $quoted_type, $quoted_info,
				$quoted_amount, $quoted_price, $quoted_ip, $quoted_ua
			)
		]);

		$self->{dbh}->commit;
	};

	if ($@) {
		$self->{dbh}->rollback;
		$self->{dbh}->{AutoCommit} = 1;
		die "add_payment transaction failed: $@";
	}

	$self->{dbh}->{AutoCommit} = 1;
}

sub process_subscription_charge {
	my ($self, $sub_id, $serial, $amount, $price, $info, $payment_time, $next_payment_time) = @_;

	# Disable AutoCommit for atomic transaction execution
	$self->{dbh}->{AutoCommit} = 0;

	eval {
		# 1. Insert membership charge into accounts table
		my $acc_sth = $self->{dbh}->prepare(qq[
			INSERT INTO accounts (type, serial, payment_time, amount, info, price, auto)
			VALUES ('membership', ?, ?, ?, ?, ?, 1)
		]);
		$acc_sth->execute($serial, $payment_time, $amount, $info, $price);

		# 2. Update subscription metadata with the new payment time state
		my $sub_sth = $self->{dbh}->prepare(qq[
			UPDATE subscriptions
			SET last_payment_time = ?,
			    next_payment_time = ?
			WHERE id = ?
		]);
		$sub_sth->execute($payment_time, $next_payment_time, $sub_id);

		$self->{dbh}->commit;
	};

	if ($@) {
		my $err = $@;
		$self->{dbh}->rollback;
		$self->{dbh}->{AutoCommit} = 1;
		die "process_subscription_charge transaction failed for sub ID $sub_id:$err";
	}

	$self->{dbh}->{AutoCommit} = 1;
	return 1;
}

sub default_price_for_serial {
	my ($self, $serial) = @_;

	my ($quoted_serial);
	$quoted_serial = $self->{dbh}->quote($serial);

	my $sth = $self->{dbh}->prepare(qq[SELECT `default_price` FROM `meters` WHERE `serial` LIKE $quoted_serial LIMIT 1]);
	$sth->execute;
	if (my $d = $sth->fetchrow_hashref) {
		# get default price for meter
		return $d->{default_price};
	}
}

sub meter_change_valve_status {
	my ($self, $serial, $status) = @_;

	warn "\n\tChanged valve status for serial: " . $serial . " to " . $status . "\n\n";

	$self->{mqtt_rpc}->call({
		serial   => $serial,
		function => $status,
		param    => '1',
		stateful => 1,
		callback => undef,
		timeout  => undef
	});

	$self->{mqtt_rpc}->call({
		serial   => $serial,
		function => 'status',
		param    => '1',
		stateful => 0,
		callback => undef,
		timeout  => undef
	});
}

# helper function to parse amount from user input
sub normalize_amount {
	my ($input) = @_;

	# Remove spaces
	$input =~ s/\s+//g;

	# Handle comma as decimal separator (EU format)
	if ($input =~ /,\d{1,2}$/) {
		# Remove all dots (assumed as thousands separator)
		$input =~ s/\.//g;
		# Replace comma with dot
		$input =~ s/,/./;
	} else {
		# Remove all commas (assumed as thousands separator)
		$input =~ s/,//g;
	}

	# Now format to 2 decimal places
	return sprintf("%.2f", $input + 0);
}

1;
