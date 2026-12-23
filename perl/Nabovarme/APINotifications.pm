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

	# GET: Fetch latest non-dismissed 'down' and latest 'up' notification per meter (serial)
	if ($r->method eq 'GET') {
		my $sth = $dbh->prepare(q[
			SELECT
				pm.id,
				pm.alarm_id,
				pm.title,
				pm.message,
				pm.url,
				pm.unix_time,
				FROM_UNIXTIME(pm.unix_time, '%e.%c.%Y %H:%i') AS time_str,
				a.id AS joined_alarm_id,
				a.serial,
				LOWER(a.snooze_auth_key) AS snooze_auth_key,
				a.default_snooze,
				a.snooze,
				a.alarm_state,
				a.`repeat`
			FROM push_messages pm
			LEFT JOIN alarms a ON a.id = pm.alarm_id
			WHERE pm.phone = ?
			  AND pm.dismissed = 0
			ORDER BY pm.unix_time DESC, pm.id DESC
		]);
		$sth->execute($phone);

		my @items;
		my %seen_meter_buckets;

		while (my $row = $sth->fetchrow_hashref) {
			if (defined $row->{alarm_id}) {
				# Hide if alarm row was deleted
				next unless defined $row->{joined_alarm_id};

				my $meter_key = defined $row->{serial} && length $row->{serial}
					? $row->{serial}
					: "alarm:" . $row->{alarm_id};

				my $is_up = (defined $row->{alarm_state} && $row->{alarm_state} == 0) ? 1 : 0;
				my $bucket = $is_up ? 'up' : 'down';

				next if $seen_meter_buckets{"$meter_key:$bucket"}++;

				$row->{event_type} = $bucket;

				# Only expose snooze_auth_key for active, repeating alarms
				if ($is_up || !defined $row->{repeat} || $row->{repeat} <= 0) {
					$row->{snooze_auth_key} = undef;
				}
			} else {
				$row->{event_type}      = 'other';
				$row->{snooze_auth_key} = undef;
			}

			delete $row->{joined_alarm_id};
			push @items, $row;
		}

		$r->print(encode_json({ success => 1, notifications => \@items }));
		return Apache2::Const::OK;
	}

	# POST: Soft-delete single notification ({ id, alarm_id? }) or all ({ all: true })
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

		my $alarm_id = (defined $data->{alarm_id} && $data->{alarm_id} =~ /^\d+$/)
			? $data->{alarm_id}
			: undef;

		if (!defined $alarm_id) {
			($alarm_id) = $dbh->selectrow_array(
				q[SELECT alarm_id FROM push_messages WHERE id = ? AND phone = ?],
				undef, $id, $phone
			);
		}

		if (defined $alarm_id) {
			# Dismiss target row and all other undismissed notifications for this alarm_id
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0 AND (id = ? OR alarm_id = ?)],
				undef, $phone, $id, $alarm_id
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
