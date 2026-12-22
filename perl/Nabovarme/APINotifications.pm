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
			ORDER BY unix_time DESC
			LIMIT 50
		]);
		$sth->execute($phone);

		my @items;
		my %keys;

		while (my $row = $sth->fetchrow_hashref) {
			# Extract 16-hex-char snooze_auth_key from URL (supports ?key=... and /snooze.html?...)
			if (defined $row->{url} && $row->{url} =~ /[?&](?:key=)?([0-9a-f]{16})\b/i) {
				$row->{snooze_auth_key} = $1;
				$keys{$1} = 1;
			} else {
				$row->{snooze_auth_key} = undef;
			}
			push @items, $row;
		}

		# Batch-fetch live alarm state for any extracted snooze keys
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
				$alarm_by_key{ $a->{snooze_auth_key} } = $a;
			}

			for my $item (@items) {
				my $k = $item->{snooze_auth_key};
				if (defined $k && exists $alarm_by_key{$k}) {
					my $a = $alarm_by_key{$k};
					$item->{default_snooze} = $a->{default_snooze};
					$item->{snooze}         = $a->{snooze};
					$item->{alarm_state}    = $a->{alarm_state};
					$item->{repeat}         = $a->{repeat};
				} else {
					$item->{snooze_auth_key} = undef;
					$item->{default_snooze}  = undef;
					$item->{snooze}          = undef;
					$item->{alarm_state}     = undef;
					$item->{repeat}          = undef;
				}
			}
		}

		$r->print(encode_json({ success => 1, notifications => \@items }));
		return Apache2::Const::OK;
	}

	# POST: Soft-delete single notification ({ id }) or all ({ all: true })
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

		$dbh->do(
			q[UPDATE push_messages SET dismissed = 1 WHERE id = ? AND phone = ?],
			undef, $id, $phone
		);

		$r->print(encode_json({ success => 1 }));
		return Apache2::Const::OK;
	}

	$r->status(Apache2::Const::HTTP_BAD_REQUEST);
	$r->print(encode_json({ success => 0, error => "Unsupported method" }));
	return Apache2::Const::OK;
}

1;
