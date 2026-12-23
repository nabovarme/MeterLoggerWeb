package Nabovarme::APINotifications;

use strict;
use warnings;
use utf8;
use Apache2::RequestRec ();
use Apache2::RequestIO ();
use Apache2::Const -compile => qw(OK HTTP_FORBIDDEN HTTP_SERVICE_UNAVAILABLE HTTP_BAD_REQUEST);
use JSON qw(encode_json decode_json);

use Nabovarme::Db;
use Nabovarme::Admin;

sub handler {
	my $r = shift;
	$r->content_type("application/json; charset=utf-8");
	$r->headers_out->set('Cache-Control' => 'no-cache, no-store, must-revalidate');

	my $admin = Nabovarme::Admin->new;
	my $phone = $admin->phone_by_cookie($r);

	unless ($phone) {
		$r->status(Apache2::Const::HTTP_FORBIDDEN);
		$r->print(encode_json({ success => 0, error => "Forbidden" }));
		return Apache2::Const::OK;
	}

	my $dbh = Nabovarme::Db->my_connect
		or return Apache2::Const::HTTP_SERVICE_UNAVAILABLE;

	# GET: Fetch latest non-dismissed notifications and enrich with snooze info from alarms
	if ($r->method eq 'GET') {
		my $sth = $dbh->prepare(q[
			SELECT
				id,
				title,
				message,
				url,
				unix_time,
				FROM_UNIXTIME(unix_time, '%e.%c.%Y %H:%i') AS time_str
			FROM push_messages
			WHERE phone = ?
			  AND dismissed = 0
			ORDER BY unix_time DESC, id DESC
		]);
		$sth->execute($phone);

		my @items;
		my %keys;

		while (my $row = $sth->fetchrow_hashref) {
			# Extract 16-hex-char snooze_auth_key from URL (supports ?key=... and /snooze.html?...)
			if (defined $row->{url} && $row->{url} =~ /[?&](?:key=)?([0-9a-f]{16})\b/i) {
				my $k = lc($1);
				$row->{snooze_auth_key} = $k;
				$keys{$k} = 1;
			} else {
				$row->{snooze_auth_key} = undef;
			}
			push @items, $row;
		}

		# Batch-fetch live alarm state for any extracted snooze keys
		my @filtered_items;
		if (%keys) {
			my @key_list = keys %keys;
			my $placeholders = join(',', ('?') x @key_list);
			my $sth_alarms = $dbh->prepare(qq[
				SELECT snooze_auth_key, default_snooze, snooze, alarm_state, `repeat`
				FROM alarms
				WHERE snooze_auth_key IN ($placeholders)
			]);
			$sth_alarms->execute(@key_list);

			my %alarm_by_key;
			while (my $a = $sth_alarms->fetchrow_hashref) {
				$alarm_by_key{ lc($a->{snooze_auth_key}) } = $a;
			}

			my %seen_alarms;
			for my $item (@items) {
				my $k = $item->{snooze_auth_key};
				if (defined $k) {
					# Keep only the newest entry per alarm key
					next if $seen_alarms{$k}++;

					if (exists $alarm_by_key{$k}) {
						my $a = $alarm_by_key{$k};
						# Hide alarms that have cleared and are up again (alarm_state == 0)
						next unless $a->{alarm_state};

						$item->{default_snooze} = $a->{default_snooze};
						$item->{snooze}         = $a->{snooze};
						$item->{alarm_state}    = $a->{alarm_state};
						$item->{repeat}         = $a->{repeat};
					} else {
						# Alarm row no longer exists in alarms table
						next;
					}
				}
				push @filtered_items, $item;
			}
		} else {
			@filtered_items = @items;
		}

		$r->print(encode_json({ success => 1, notifications => \@filtered_items }));
		return Apache2::Const::OK;
	}

	# POST: Soft-delete single notification ({ id, snooze_auth_key? }) or all ({ all: true })
	if ($r->method eq 'POST') {
		my $body = '';
		my $len = $r->headers_in->{'Content-Length'} || 0;
		$r->read($body, $len) if $len > 0;
		my $data = eval { decode_json($body) } || {};

		if ($data->{all}) {
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0],
				undef, $phone
			);
			$r->print(encode_json({ success => 1 }));
			return Apache2::Const::OK;
		}

		my $id = $data->{id};
		unless ($id && $id =~ /^\d+$/) {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Missing id" }));
			return Apache2::Const::OK;
		}

		# Resolve snooze_auth_key from request payload or from the target row's URL
		my $key;
		if (defined $data->{snooze_auth_key} && $data->{snooze_auth_key} =~ /^([0-9a-f]{16})$/i) {
			$key = lc($1);
		} else {
			my ($url) = $dbh->selectrow_array(
				q[SELECT url FROM push_messages WHERE id = ? AND phone = ?],
				undef, $id, $phone
			);
			if (defined $url && $url =~ /[?&](?:key=)?([0-9a-f]{16})\b/i) {
				$key = lc($1);
			}
		}

		if (defined $key) {
			# Dismiss the target row and all older undismissed notifications for the same alarm
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0 AND (id = ? OR LOWER(url) LIKE ?)],
				undef, $phone, $id, "%$key%"
			);
		} else {
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE id = ? AND phone = ?],
				undef, $id, $phone
			);
		}

		$r->print(encode_json({ success => 1 }));
		return Apache2::Const::OK;
	}

	$r->status(Apache2::Const::HTTP_BAD_REQUEST);
	$r->print(encode_json({ success => 0, error => "Unsupported method" }));
	return Apache2::Const::OK;
}

1;
